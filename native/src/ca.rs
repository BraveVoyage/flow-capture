//! Certificate authority and per-host leaf certificate generation for HTTPS
//! interception (MITM), plus the rustls server/client configurations.
//!
//! Security properties:
//! - The CA private key is written with `0600` permissions on Unix.
//! - The CA uses `BasicConstraints::Constrained(0)` (cannot mint sub-CAs).
//! - Upstream TLS connections verify the real server certificate chain against
//!   the Mozilla root set (webpki-roots); interception does not weaken upstream
//!   verification.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use rcgen::{
    BasicConstraints, Certificate, CertificateParams, DistinguishedName, DnType,
    ExtendedKeyUsagePurpose, IsCa, KeyPair, KeyUsagePurpose, SanType, SerialNumber,
    PKCS_ECDSA_P256_SHA256,
};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::{ClientConfig, RootCertStore, ServerConfig};
use x509_parser::parse_x509_certificate;

/// In-memory CA context used to sign leaf certificates.
struct CaContext {
    /// rcgen certificate used as the issuer for leaves.
    signer: Certificate,
    /// CA private key used to sign generated leaf certificates.
    signer_key: KeyPair,
    /// DER encoding of the CA certificate as installed in the OS trust store,
    /// included in every leaf chain so clients can build a path to the trusted CA.
    ca_der: CertificateDer<'static>,
}

fn ca_context() -> &'static OnceLock<Arc<CaContext>> {
    static CTX: OnceLock<Arc<CaContext>> = OnceLock::new();
    &CTX
}

fn ca_initialization_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Maximum number of per-host leaf configs kept in memory. A long-running proxy
/// that talks to thousands of distinct hosts can no longer grow without bound;
/// evicted hosts simply regenerate their (cheap) leaf cert on next use.
const MAX_LEAF_CACHE: usize = 1024;

/// Keep generated MITM leaf certificates within Apple's TLS lifetime limits.
/// The five-minute backdate tolerates modest device/desktop clock skew while
/// keeping the total validity period below 398 days.
const LEAF_BACKDATE: Duration = Duration::from_secs(5 * 60);
const LEAF_VALIDITY: Duration = Duration::from_secs(397 * 24 * 60 * 60);

/// Bounded leaf-certificate cache with FIFO eviction.
struct LeafCache {
    map: HashMap<String, Arc<ServerConfig>>,
    order: VecDeque<String>,
}

impl LeafCache {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn get(&self, host: &str) -> Option<Arc<ServerConfig>> {
        self.map.get(host).cloned()
    }

    fn insert(&mut self, host: String, config: Arc<ServerConfig>) {
        if self.map.insert(host.clone(), config).is_none() {
            self.order.push_back(host);
            while self.order.len() > MAX_LEAF_CACHE {
                if let Some(evicted) = self.order.pop_front() {
                    self.map.remove(&evicted);
                }
            }
        }
    }
}

fn leaf_cache() -> &'static Mutex<LeafCache> {
    static CACHE: OnceLock<Mutex<LeafCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(LeafCache::new()))
}

/// A fresh 128-bit random certificate serial. CA/Browser Forum baseline
/// requirements mandate >=64 bits of entropy; rcgen's default (an unset serial)
/// is not random, so we set one explicitly for the CA and every leaf. Derived
/// from a v4 UUID (CSPRNG-backed) to avoid pulling in a separate RNG crate.
fn random_serial() -> SerialNumber {
    SerialNumber::from_slice(uuid::Uuid::new_v4().as_bytes())
}

/// Directory holding the CA material (`~/.flow-capture`).
pub fn cert_dir() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".flow-capture"))
}

/// Path to the CA certificate that the user installs into their trust store.
pub fn ca_cert_path() -> Option<PathBuf> {
    cert_dir().map(|d| d.join("ca.pem"))
}

/// Ensure the CA exists (loading it from disk or generating a new one) and load
/// it into memory. Idempotent.
pub fn ensure_ca() -> Result<(), String> {
    if ca_context().get().is_some() {
        return Ok(());
    }

    let dir = cert_dir().ok_or("cannot determine home directory")?;
    ensure_ca_in_dir(ca_context(), ca_initialization_lock(), &dir).map(|_| ())
}

fn ensure_ca_in_dir(
    context: &OnceLock<Arc<CaContext>>,
    initialization_lock: &Mutex<()>,
    dir: &Path,
) -> Result<Arc<CaContext>, String> {
    if let Some(context) = context.get() {
        return Ok(context.clone());
    }

    // prepare_ca() and start_proxy() are separate async N-API calls, so both can
    // reach first-run generation concurrently on the Tokio runtime. Protect
    // directory creation, cert/key loading or generation, and publication as one
    // operation.
    let _guard = initialization_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(context) = context.get() {
        return Ok(context.clone());
    }

    fs::create_dir_all(dir).map_err(|e| format!("failed to create cert directory: {e}"))?;
    let cert_path = dir.join("ca.pem");
    let key_path = dir.join("ca-key.pem");
    let (signer, signer_key, ca_der) = load_or_generate_ca(&cert_path, &key_path)?;
    let initialized = Arc::new(CaContext {
        signer,
        signer_key,
        ca_der,
    });

    if context.set(initialized.clone()).is_err() {
        return context
            .get()
            .cloned()
            .ok_or_else(|| "CA initialization state was lost".to_string());
    }
    Ok(initialized)
}

#[derive(Debug)]
enum LoadCaError {
    KeyMismatch,
    Other(String),
}

impl std::fmt::Display for LoadCaError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::KeyMismatch => formatter.write_str("CA certificate and private key do not match"),
            Self::Other(message) => formatter.write_str(message),
        }
    }
}

fn load_or_generate_ca(
    cert_path: &PathBuf,
    key_path: &PathBuf,
) -> Result<(Certificate, KeyPair, CertificateDer<'static>), String> {
    if !cert_path.exists() || !key_path.exists() {
        return generate_ca(cert_path, key_path);
    }

    match load_ca(cert_path, key_path) {
        Ok(context) => Ok(context),
        Err(LoadCaError::KeyMismatch) => {
            let (cert_backup, key_backup) = quarantine_mismatched_ca(cert_path, key_path)?;
            eprintln!(
                "Flow Capture CA certificate/private key mismatch; moved invalid material to {} and {}. A new CA was generated and must be reinstalled on client devices.",
                cert_backup.display(),
                key_backup.display()
            );
            generate_ca(cert_path, key_path)
        }
        Err(LoadCaError::Other(message)) => Err(message),
    }
}

fn load_ca(
    cert_path: &PathBuf,
    key_path: &PathBuf,
) -> Result<(Certificate, KeyPair, CertificateDer<'static>), LoadCaError> {
    // Re-assert owner-only permissions on the existing private key. The write
    // path already sets 0600, but a key restored from backup, copied in, or left
    // by an older build could be world-readable; tighten it before use.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(key_path, fs::Permissions::from_mode(0o600));
    }

    let cert_pem = fs::read_to_string(cert_path)
        .map_err(|e| LoadCaError::Other(format!("failed to read CA cert: {e}")))?;
    let key_pem = fs::read_to_string(key_path)
        .map_err(|e| LoadCaError::Other(format!("failed to read CA key: {e}")))?;

    // Preserve the exact DER of the installed CA certificate for the leaf chain.
    let ca_der = CertificateDer::from_pem_slice(cert_pem.as_bytes())
        .map_err(|e| LoadCaError::Other(format!("failed to parse CA cert PEM: {e}")))?;

    let key_pair = KeyPair::from_pem(&key_pem)
        .map_err(|e| LoadCaError::Other(format!("failed to parse CA key: {e}")))?;
    let (_, parsed_ca) = parse_x509_certificate(ca_der.as_ref())
        .map_err(|e| LoadCaError::Other(format!("failed to parse CA certificate DER: {e}")))?;
    if parsed_ca.public_key().raw != key_pair.public_key_der() {
        return Err(LoadCaError::KeyMismatch);
    }

    let params = CertificateParams::from_ca_cert_pem(&cert_pem)
        .map_err(|e| LoadCaError::Other(format!("failed to load CA params: {e}")))?;
    let signer = params
        .self_signed(&key_pair)
        .map_err(|e| LoadCaError::Other(format!("failed to build CA signer: {e}")))?;

    Ok((signer, key_pair, ca_der))
}

fn quarantine_mismatched_ca(
    cert_path: &Path,
    key_path: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    let suffix = format!("mismatched-{}", uuid::Uuid::new_v4().simple());
    let cert_backup = backup_path(cert_path, &suffix)?;
    let key_backup = backup_path(key_path, &suffix)?;

    fs::rename(cert_path, &cert_backup)
        .map_err(|e| format!("failed to quarantine mismatched CA certificate: {e}"))?;
    if let Err(error) = fs::rename(key_path, &key_backup) {
        let _ = fs::rename(&cert_backup, cert_path);
        return Err(format!(
            "failed to quarantine mismatched CA private key: {error}"
        ));
    }

    Ok((cert_backup, key_backup))
}

fn backup_path(path: &Path, suffix: &str) -> Result<PathBuf, String> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| format!("invalid CA material path: {}", path.display()))?;
    Ok(path.with_file_name(format!("{file_name}.{suffix}")))
}

fn generate_ca(
    cert_path: &PathBuf,
    key_path: &PathBuf,
) -> Result<(Certificate, KeyPair, CertificateDer<'static>), String> {
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "Flow Capture CA");
    dn.push(DnType::OrganizationName, "Flow Capture");
    params.distinguished_name = dn;
    params.serial_number = Some(random_serial());
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    params.not_before = rcgen::date_time_ymd(2020, 1, 1);
    params.not_after = rcgen::date_time_ymd(2035, 1, 1);
    let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("failed to generate CA key pair: {e}"))?;
    let cert = params
        .self_signed(&key_pair)
        .map_err(|e| format!("failed to create CA certificate: {e}"))?;
    let cert_pem = cert.pem();
    let key_pem = key_pair.serialize_pem();
    let ca_der = cert.der().clone();

    fs::write(cert_path, cert_pem.as_bytes())
        .map_err(|e| format!("failed to write CA cert: {e}"))?;
    write_private_key(key_path, key_pem.as_bytes())?;

    Ok((cert, key_pair, ca_der))
}

/// Write the CA private key with owner-only permissions.
///
/// On Unix the file is created with mode `0600` atomically, so there is no
/// window in which the key is world-readable (no create-then-chmod TOCTOU).
#[cfg(unix)]
fn write_private_key(path: &PathBuf, contents: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)
        .map_err(|e| format!("failed to open CA key for writing: {e}"))?;
    file.write_all(contents)
        .map_err(|e| format!("failed to write CA key: {e}"))?;

    // `mode` only applies on creation; enforce 0600 in case the file pre-existed
    // with looser permissions.
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    Ok(())
}

#[cfg(not(unix))]
fn write_private_key(path: &PathBuf, contents: &[u8]) -> Result<(), String> {
    // On Windows the file inherits the user's profile ACL (the home directory is
    // already restricted to the current user), so a plain write is sufficient.
    fs::write(path, contents).map_err(|e| format!("failed to write CA key: {e}"))
}

fn leaf_params_for_host(host: &str, now: SystemTime) -> Result<CertificateParams, String> {
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, host);
    params.distinguished_name = dn;
    params.serial_number = Some(random_serial());
    params.subject_alt_names = vec![match host.parse::<IpAddr>() {
        Ok(ip) => SanType::IpAddress(ip),
        Err(_) => SanType::DnsName(
            host.try_into()
                .map_err(|e| format!("invalid DNS name for leaf certificate: {e}"))?,
        ),
    }];
    params.is_ca = IsCa::NoCa;
    params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];

    let not_before = now
        .checked_sub(LEAF_BACKDATE)
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let not_after = now
        .checked_add(LEAF_VALIDITY)
        .ok_or("leaf certificate validity overflow")?;
    params.not_before = not_before.into();
    params.not_after = not_after.into();
    Ok(params)
}

/// Build (and cache) a rustls server configuration presenting a freshly minted
/// leaf certificate for `host`, signed by the CA.
pub fn server_config_for_host(host: &str) -> Result<Arc<ServerConfig>, String> {
    get_or_generate_leaf(host, || generate_leaf_config(host))
}

/// Cache-miss path of [`server_config_for_host`], split out so the single-flight
/// logic is testable without real certificate generation.
fn get_or_generate_leaf(
    host: &str,
    generate: impl FnOnce() -> Result<Arc<ServerConfig>, String>,
) -> Result<Arc<ServerConfig>, String> {
    if let Some(cfg) = leaf_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(host)
    {
        return Ok(cfg);
    }

    // Single-flight: hold the generation lock across the re-check, generation,
    // and insert so concurrent CONNECTs to the same uncached host mint exactly
    // one certificate — the losers wait, then hit the cache. A global lock (not
    // per-host) is enough: generation is a few milliseconds of CPU and a
    // per-host in-flight table would need lifecycle management for no real gain.
    let _guard = leaf_generation_lock()
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if let Some(cfg) = leaf_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(host)
    {
        return Ok(cfg);
    }

    let config = generate()?;
    leaf_cache()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(host.to_string(), config.clone());
    Ok(config)
}

fn leaf_generation_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn generate_leaf_config(host: &str) -> Result<Arc<ServerConfig>, String> {
    let ctx = ca_context().get().ok_or("CA not initialized")?.clone();

    let params = leaf_params_for_host(host, SystemTime::now())?;
    let leaf_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
        .map_err(|e| format!("failed to generate leaf key: {e}"))?;
    let leaf = params
        .signed_by(&leaf_key, &ctx.signer, &ctx.signer_key)
        .map_err(|e| format!("failed to sign leaf cert: {e}"))?;

    let chain = vec![leaf.der().clone(), ctx.ca_der.clone()];
    let private_key = PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into());
    let config = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(chain, private_key)
        .map_err(|e| format!("failed to build server config: {e}"))?;

    Ok(Arc::new(config))
}

/// Shared rustls client configuration that verifies upstream servers against the
/// Mozilla root certificate set.
pub fn client_config() -> Arc<ClientConfig> {
    static CFG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CFG.get_or_init(|| {
        let roots = RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let config = ClientConfig::builder()
            .with_root_certificates(roots)
            .with_no_client_auth();
        Arc::new(config)
    })
    .clone()
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_ca_in_dir, generate_ca, get_or_generate_leaf, leaf_params_for_host, load_ca,
        load_or_generate_ca, CaContext, LeafCache, LoadCaError, LEAF_VALIDITY, MAX_LEAF_CACHE,
    };
    use rustls::ServerConfig;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Barrier, Mutex, OnceLock};
    use std::thread;
    use std::time::Duration;

    #[derive(Debug)]
    struct NoCertResolver;
    impl rustls::server::ResolvesServerCert for NoCertResolver {
        fn resolve(
            &self,
            _client_hello: rustls::server::ClientHello,
        ) -> Option<Arc<rustls::sign::CertifiedKey>> {
            None
        }
    }

    fn dummy_config() -> Arc<ServerConfig> {
        // A config with no resolved cert is fine for exercising cache bookkeeping.
        Arc::new(
            ServerConfig::builder()
                .with_no_client_auth()
                .with_cert_resolver(Arc::new(NoCertResolver)),
        )
    }

    fn temp_ca_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "flow-capture-ca-{label}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn concurrent_ca_initialization_publishes_one_matching_material_set() {
        const WORKERS: usize = 8;
        let dir = Arc::new(temp_ca_dir("concurrent"));
        let context = Arc::new(OnceLock::<Arc<CaContext>>::new());
        let initialization_lock = Arc::new(Mutex::new(()));
        let barrier = Arc::new(Barrier::new(WORKERS));

        let workers = (0..WORKERS)
            .map(|_| {
                let dir = dir.clone();
                let context = context.clone();
                let initialization_lock = initialization_lock.clone();
                let barrier = barrier.clone();
                thread::spawn(move || {
                    barrier.wait();
                    ensure_ca_in_dir(&context, &initialization_lock, &dir).unwrap()
                })
            })
            .collect::<Vec<_>>();

        let initialized = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect::<Vec<_>>();
        for context in &initialized[1..] {
            assert!(Arc::ptr_eq(&initialized[0], context));
        }

        let (_, _, disk_der) = load_ca(&dir.join("ca.pem"), &dir.join("ca-key.pem"))
            .expect("concurrent initialization must leave a matching cert/key pair");
        assert_eq!(disk_der.as_ref(), initialized[0].ca_der.as_ref());
    }

    #[test]
    fn mismatched_ca_key_pair_is_quarantined_and_regenerated() {
        let root = temp_ca_dir("mismatch");
        let first_dir = root.join("first");
        let second_dir = root.join("second");
        let active_dir = root.join("active");
        fs::create_dir_all(&first_dir).unwrap();
        fs::create_dir_all(&second_dir).unwrap();
        fs::create_dir_all(&active_dir).unwrap();

        let first_cert = first_dir.join("ca.pem");
        let first_key = first_dir.join("ca-key.pem");
        let second_cert = second_dir.join("ca.pem");
        let second_key = second_dir.join("ca-key.pem");
        generate_ca(&first_cert, &first_key).unwrap();
        generate_ca(&second_cert, &second_key).unwrap();

        let active_cert = active_dir.join("ca.pem");
        let active_key = active_dir.join("ca-key.pem");
        fs::copy(&first_cert, &active_cert).unwrap();
        fs::copy(&second_key, &active_key).unwrap();
        assert!(matches!(
            load_ca(&active_cert, &active_key),
            Err(LoadCaError::KeyMismatch)
        ));

        let old_cert = fs::read(&active_cert).unwrap();
        let old_key = fs::read(&active_key).unwrap();
        load_or_generate_ca(&active_cert, &active_key).unwrap();

        load_ca(&active_cert, &active_key).expect("regenerated CA and key must match");
        assert_ne!(fs::read(&active_cert).unwrap(), old_cert);
        assert_ne!(fs::read(&active_key).unwrap(), old_key);

        let backups = fs::read_dir(&active_dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".mismatched-"))
            .collect::<Vec<_>>();
        assert_eq!(backups.len(), 2);

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn leaf_validity_stays_below_apple_398_day_limit() {
        let now = std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_800_000_000);
        let params = leaf_params_for_host("api.example.com", now).unwrap();
        let validity = params.not_after - params.not_before;

        assert!(validity.whole_seconds() < 398 * 24 * 60 * 60);
        assert_eq!(
            params.not_after.unix_timestamp()
                - now.duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() as i64,
            LEAF_VALIDITY.as_secs() as i64
        );
    }

    #[test]
    fn leaf_contains_server_auth_and_digital_signature_usage() {
        let params = leaf_params_for_host("api.example.com", std::time::SystemTime::now()).unwrap();

        assert_eq!(
            params.extended_key_usages,
            vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth]
        );
        assert_eq!(
            params.key_usages,
            vec![rcgen::KeyUsagePurpose::DigitalSignature]
        );
    }

    #[test]
    fn leaf_cache_evicts_oldest_past_capacity() {
        let mut cache = LeafCache::new();
        for i in 0..(MAX_LEAF_CACHE + 10) {
            cache.insert(format!("host-{i}"), dummy_config());
        }
        assert!(cache.map.len() <= MAX_LEAF_CACHE);
        // The earliest-inserted hosts should have been evicted.
        assert!(cache.get("host-0").is_none());
        assert!(cache.get(&format!("host-{}", MAX_LEAF_CACHE + 9)).is_some());
    }

    #[test]
    fn leaf_cache_reinsert_does_not_grow_order() {
        let mut cache = LeafCache::new();
        cache.insert("a".into(), dummy_config());
        cache.insert("a".into(), dummy_config());
        assert_eq!(cache.order.len(), 1);
        assert_eq!(cache.map.len(), 1);
    }

    #[test]
    fn concurrent_leaf_generation_for_one_host_mints_exactly_once() {
        const WORKERS: usize = 8;
        // Unique per run so the shared leaf cache cannot satisfy the miss.
        let host = format!("single-flight-{}.test", uuid::Uuid::new_v4().simple());
        let barrier = Arc::new(Barrier::new(WORKERS));
        let minted = Arc::new(Mutex::new(0_u32));

        let workers = (0..WORKERS)
            .map(|_| {
                let host = host.clone();
                let barrier = barrier.clone();
                let minted = minted.clone();
                thread::spawn(move || {
                    barrier.wait();
                    get_or_generate_leaf(&host, || {
                        *minted.lock().unwrap() += 1;
                        // Widen the race window so a missing single-flight lock
                        // would reliably produce duplicate generations.
                        thread::sleep(Duration::from_millis(10));
                        Ok(dummy_config())
                    })
                })
            })
            .collect::<Vec<_>>();

        let configs = workers
            .into_iter()
            .map(|worker| worker.join().unwrap().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(*minted.lock().unwrap(), 1);
        for config in &configs[1..] {
            assert!(Arc::ptr_eq(&configs[0], config));
        }
    }
}

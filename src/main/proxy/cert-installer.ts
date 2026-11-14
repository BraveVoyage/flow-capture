/**
 * Cross-platform CA certificate installation helper.
 *
 * The native proxy generates a local CA (see native/src/ca.rs). To intercept
 * HTTPS the user must trust that CA. This module performs a best-effort,
 * user-scoped trust installation per platform, falling back to revealing the
 * certificate so the user can install it manually.
 *
 * All external commands use `execFile` with argument arrays (no shell), so the
 * certificate path cannot be interpreted as a command.
 */

import { execFile } from 'child_process'
import { promisify } from 'util'
import { shell } from 'electron'
import os from 'os'
import path from 'path'
import { existsSync } from 'fs'

const execFileAsync = promisify(execFile)

export interface CertInstallResult {
  /** True if we successfully (or very likely) installed/trusted the CA. */
  installed: boolean
  /** True if the user must finish the process manually. */
  manual: boolean
  /** Absolute path to the CA certificate on disk. */
  certPath: string
  /** Human-readable status for the UI. */
  message: string
}

/**
 * Install/trust the CA certificate for the current user.
 * Never throws; failures are reported via the returned result.
 */
export async function installCertificate(certPath: string): Promise<CertInstallResult> {
  if (!certPath || !existsSync(certPath)) {
    return {
      installed: false,
      manual: true,
      certPath,
      message: 'CA certificate not found. Start the proxy once to generate it.'
    }
  }

  try {
    switch (os.platform()) {
      case 'darwin':
        return await installMac(certPath)
      case 'win32':
        return await installWindows(certPath)
      case 'linux':
        return await installLinux(certPath)
      default:
        return manualResult(certPath, 'Unsupported platform; install the CA manually.')
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return manualResult(certPath, `Automatic install failed: ${message}`)
  }
}

/**
 * Reveal the certificate file in the OS file manager so the user can install it
 * manually if automatic installation is not possible.
 */
export async function revealCertificate(certPath: string): Promise<void> {
  if (certPath && existsSync(certPath)) {
    shell.showItemInFolder(certPath)
  }
}

// --- macOS -----------------------------------------------------------------

async function installMac(certPath: string): Promise<CertInstallResult> {
  const loginKeychain = path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db')
  // Adds the cert to the user's login keychain as a trusted root. macOS will
  // prompt the user to authorize the trust change (no sudo required).
  await execFileAsync('security', [
    'add-trusted-cert',
    '-r',
    'trustRoot',
    '-k',
    loginKeychain,
    certPath
  ])
  return {
    installed: true,
    manual: false,
    certPath,
    message: 'CA certificate trusted in your login keychain.'
  }
}

// --- Windows ---------------------------------------------------------------

async function installWindows(certPath: string): Promise<CertInstallResult> {
  // Adds to the current-user Root store; no administrator rights required.
  // Windows shows a confirmation dialog the user must accept.
  await execFileAsync('certutil', ['-addstore', '-user', 'Root', certPath])
  return {
    installed: true,
    manual: false,
    certPath,
    message: 'CA certificate added to your user Root store.'
  }
}

// --- Linux -----------------------------------------------------------------

async function installLinux(certPath: string): Promise<CertInstallResult> {
  // System-wide trust requires root (copy into /usr/local/share/ca-certificates
  // then run update-ca-certificates). We do not silently elevate; guide the
  // user instead and reveal the file.
  return manualResult(
    certPath,
    'On Linux, copy the certificate to /usr/local/share/ca-certificates ' +
      'and run "sudo update-ca-certificates" to trust it.'
  )
}

function manualResult(certPath: string, message: string): CertInstallResult {
  return { installed: false, manual: true, certPath, message }
}

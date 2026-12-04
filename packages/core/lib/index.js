/**
 * @dsh-ssh/core — the connection engine behind dsh-ssh-desktop.
 *
 * Pure Node: no Electron. Two transports reach the server — the system `ssh`
 * client with the user's own `~/.ssh/config`, and a direct `ssh2` connection
 * for username + password logins. The rest is the same either way.
 *
 * @module @dsh-ssh/core
 */

export { createStore, defaults, newId, normalize, validate, STORE_FILE } from './config.js'
export { LogRing, redact } from './log.js'
export { LINK_SECRET_ENV, parseLaunchUrl, probe, readLinkSecret, readLog, startCommand, stopRemote } from './remote.js'
export { LINK_PROTOCOL, linkClient, taskEvent } from './link-client.js'
export { RemoteSession } from './session.js'
export { HostKeyError, PasswordTransport, hostKeyFingerprint } from './ssh2-transport.js'
export { SystemSshTransport, baseSshArgs, probeListener, runSsh, sshAvailable, sshCommand, waitForListener } from './transports.js'
export {
  DSH_TAGS, NODE_MAJOR, SOURCES, compareVersions, inspectCommand, parseInspection, planInstall, pluginUploadInput, stepScript,
} from './install.js'
export { describeDestination, parseSshG, resolveSshTarget } from './ssh-config.js'

/**
 * Entry of the ConsoleUI browser bundle (bundle-console.mts): everything the
 * static noVNC and SPICE pages call through window.ConsoleUI.
 */
export * from './viewport'
export { EMPTY_MEDIA, listOpticalDrives, slotLabel } from './media'
export { mountMediaMenu } from './mediaMenu'
export { createEmbedBridge } from './embed'
export { ACCESS_REVOKED_CODE, accessRevokedDetail, accessRevokedReason, watchConsoleSockets } from './accessRevoked'

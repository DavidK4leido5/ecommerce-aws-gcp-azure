/* Northstar Supply storefront runtime configuration.
 *
 * Loaded before the app bundle. The checked-in default is for same-origin hosting
 * behind the gateway: apiBaseUrl is empty, so the app calls relative /api/... paths
 * on this origin, and basename is empty because the storefront is served at /.
 *
 * GitHub Pages: scripts/build-pages.mjs overwrites this file in the artifact with
 *   window.__NORTHSTAR_CONFIG__ = {"apiBaseUrl":"https://<api-host>","basename":"/ecommerce-aws-gcp-azure"};
 * so the app calls the HTTPS API origin and routes under the project subpath.
 */
window.__NORTHSTAR_CONFIG__ = { apiBaseUrl: '', basename: '' };

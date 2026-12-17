/* Northstar Supply storefront runtime configuration.
 *
 * Loaded before app.js. The checked-in default is for same-origin hosting
 * behind the gateway: apiBaseUrl is empty, so app.js calls relative /api/...
 * paths on this origin.
 *
 * Static GitHub Pages deployment: the Pages workflow overwrites this file
 * with the public HTTPS gateway/API origin, for example:
 *   window.__NORTHSTAR_CONFIG__ = { apiBaseUrl: 'https://api.49-148-35-181.sslip.io' };
 * app.js trims trailing slashes; an empty or missing value means same-origin.
 */
window.__NORTHSTAR_CONFIG__ = { apiBaseUrl: '' };

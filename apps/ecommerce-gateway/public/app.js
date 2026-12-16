/* Northstar Supply storefront. Vanilla JS, no dependencies.
 *
 * Works same-origin behind the gateway (empty apiBaseUrl -> relative /api/... paths) and as a
 * static GitHub Pages site: config.js sets window.__NORTHSTAR_CONFIG__.apiBaseUrl to the public
 * gateway/API origin, and all API URLs are built from it with trailing slashes trimmed.
 */
(function () {
  'use strict';

  var CART_STORAGE_KEY = 'northstar.cart.v1';
  var LOW_STOCK_THRESHOLD = 15;
  var MAX_ITEM_QUANTITY = 99;
  var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var TOAST_MS = 2600;

  /* ---------- API base configuration ---------- */

  // Resolves window.__NORTHSTAR_CONFIG__.apiBaseUrl: trim whitespace and trailing slashes;
  // empty, blank, '/', or an invalid value means same-origin (''), keeping relative /api/... URLs.
  function resolveApiBaseUrl(config) {
    var raw = config && typeof config === 'object' && typeof config.apiBaseUrl === 'string'
      ? config.apiBaseUrl.trim()
      : '';
    if (raw === '' || raw === '/') return '';
    return raw.replace(/\/+$/, '');
  }

  function readApiBaseUrl() {
    var config = typeof window !== 'undefined' && window ? window.__NORTHSTAR_CONFIG__ : undefined;
    return resolveApiBaseUrl(config);
  }

  function buildApiUrl(pathname, baseUrl) {
    var path = String(pathname || '');
    if (path.charAt(0) !== '/') path = '/' + path;
    var base = typeof baseUrl === 'string' ? baseUrl.replace(/\/+$/, '') : '';
    return base + path;
  }

  // Resolved once at startup, after config.js has run and before any API call.
  var API_BASE_URL = readApiBaseUrl();

  function apiUrl(pathname) {
    return buildApiUrl(pathname, API_BASE_URL);
  }

  var GLYPH_RULES = [
    ['earbud', 'glyph-earbuds'],
    ['headphone', 'glyph-headphones'],
    ['keyboard', 'glyph-keyboard'],
    ['pour-over', 'glyph-pour-over'],
    ['coffee', 'glyph-pour-over'],
    ['mug', 'glyph-mug'],
    ['lamp', 'glyph-lamp'],
    ['ssd', 'glyph-ssd'],
    ['drive', 'glyph-ssd'],
    ['laptop', 'glyph-laptop-stand'],
    ['stand', 'glyph-laptop-stand'],
    ['cable', 'glyph-cable'],
    ['desk mat', 'glyph-desk-mat'],
    ['mat', 'glyph-desk-mat']
  ];

  var ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  var state = {
    products: [],
    productsLoaded: false,
    productsLoading: true,
    productsError: '',
    refreshing: false,
    cart: [],
    cartNotice: '',
    email: '',
    checkingOut: false,
    checkoutError: '',
    pendingCheckout: null,
    receipt: null,
    lastFocusBeforeCart: null
  };

  var els = {};
  var cartOpen = false;
  var toastTimer = null;
  var pendingCartFocus = null;
  var receiptFocusTarget = 'cart';
  var mobileQuery = null;

  function byId(id) {
    return document.getElementById(id);
  }

  /* ---------- small helpers ---------- */

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ESCAPES[ch];
    });
  }

  function formatMoney(cents, currency) {
    var amount = Number.isFinite(Number(cents)) ? Number(cents) / 100 : 0;
    var code = typeof currency === 'string' && currency ? currency.toUpperCase() : 'USD';
    try {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(amount);
    } catch (_error) {
      return '$' + amount.toFixed(2);
    }
  }

  function formatDateTime(value) {
    var date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return typeof value === 'string' ? value : '';
    try {
      return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(date);
    } catch (_error) {
      return date.toLocaleString();
    }
  }

  async function readJson(response) {
    try {
      var text = await response.text();
      if (!text) return null;
      return JSON.parse(text);
    } catch (_error) {
      return null;
    }
  }

  function prefersReducedMotion() {
    return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function newIdempotencyKey() {
    var cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
      try { return cryptoApi.randomUUID(); } catch (_error) { /* fall through */ }
    }
    var bytes = new Uint8Array(16);
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
      cryptoApi.getRandomValues(bytes);
    } else {
      for (var i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = Array.prototype.map.call(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  /* ---------- catalog helpers ---------- */

  function isValidProduct(raw) {
    return Boolean(raw) && typeof raw === 'object' && typeof raw.id === 'string' && raw.id !== '' && typeof raw.name === 'string';
  }

  function normalizeProduct(raw) {
    var price = Number(raw.priceCents);
    var available = Number(raw.available);
    var reserved = Number(raw.reserved);
    return {
      id: raw.id,
      name: raw.name || 'Untitled product',
      description: typeof raw.description === 'string' ? raw.description : '',
      priceCents: Number.isFinite(price) ? Math.max(0, Math.trunc(price)) : 0,
      currency: typeof raw.currency === 'string' && raw.currency ? raw.currency : 'USD',
      available: Number.isFinite(available) ? Math.max(0, Math.trunc(available)) : 0,
      reserved: Number.isFinite(reserved) ? Math.max(0, Math.trunc(reserved)) : 0
    };
  }

  function productById(productId) {
    for (var i = 0; i < state.products.length; i += 1) {
      if (state.products[i].id === productId) return state.products[i];
    }
    return null;
  }

  function stockState(product) {
    var available = Math.max(0, Math.trunc(Number(product.available) || 0));
    if (available <= 0) return { kind: 'out', label: 'Out of stock', available: 0 };
    if (available <= LOW_STOCK_THRESHOLD) return { kind: 'low', label: 'Only ' + available + ' left', available: available };
    return { kind: 'in', label: 'In stock', available: available };
  }

  function glyphFor(product) {
    var haystack = ((product.name || '') + ' ' + (product.description || '')).toLowerCase();
    for (var i = 0; i < GLYPH_RULES.length; i += 1) {
      if (haystack.indexOf(GLYPH_RULES[i][0]) !== -1) return GLYPH_RULES[i][1];
    }
    return 'glyph-star';
  }

  function artClassForIndex(index) {
    return 'art-' + (((index % 10) + 10) % 10);
  }

  function artClassForProduct(productId) {
    for (var i = 0; i < state.products.length; i += 1) {
      if (state.products[i].id === productId) return artClassForIndex(i);
    }
    var hash = 0;
    var text = String(productId || '');
    for (var j = 0; j < text.length; j += 1) hash = (hash * 31 + text.charCodeAt(j)) >>> 0;
    return artClassForIndex(hash);
  }

  /* ---------- cart helpers ---------- */

  function cartQty(productId) {
    for (var i = 0; i < state.cart.length; i += 1) {
      if (state.cart[i].productId === productId) return state.cart[i].quantity;
    }
    return 0;
  }

  function cartCount() {
    return state.cart.reduce(function (sum, item) { return sum + item.quantity; }, 0);
  }

  function knownCartLines() {
    var lines = [];
    state.cart.forEach(function (item) {
      var product = productById(item.productId);
      if (product) lines.push({ item: item, product: product });
    });
    return lines;
  }

  function loadStoredCart() {
    try {
      var raw = window.localStorage.getItem(CART_STORAGE_KEY);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      var byId = new Map();
      parsed.forEach(function (entry) {
        if (!entry || typeof entry !== 'object') return;
        var productId = typeof entry.productId === 'string' ? entry.productId : '';
        var quantity = Number(entry.quantity);
        if (!productId || !Number.isInteger(quantity) || quantity < 1) return;
        var clamped = Math.min(quantity, MAX_ITEM_QUANTITY);
        byId.set(productId, Math.min(MAX_ITEM_QUANTITY, (byId.get(productId) || 0) + clamped));
      });
      return Array.from(byId.entries()).map(function (pair) {
        return { productId: pair[0], quantity: pair[1] };
      });
    } catch (_error) {
      return [];
    }
  }

  function saveCart() {
    try {
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(state.cart));
    } catch (_error) {
      /* storage can be unavailable in private mode; the cart still works in memory */
    }
  }

  function reconcileCart() {
    var next = [];
    var changed = false;
    state.cart.forEach(function (item) {
      var product = productById(item.productId);
      if (!product || product.available <= 0) { changed = true; return; }
      var qty = Math.min(item.quantity, product.available, MAX_ITEM_QUANTITY);
      if (qty !== item.quantity) changed = true;
      if (qty > 0) next.push({ productId: item.productId, quantity: qty });
    });
    state.cart = next;
    if (changed) {
      saveCart();
      state.cartNotice = 'We adjusted your cart to match current stock.';
    }
  }

  function itemLimitMessage(product) {
    return 'You\'ve reached the ' + MAX_ITEM_QUANTITY + '-item limit for ' + product.name + '.';
  }

  /* ---------- toast ---------- */

  function showToast(message) {
    if (!els.toast) return;
    els.toast.textContent = message;
    els.toast.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.classList.remove('is-visible');
    }, TOAST_MS);
  }

  /* ---------- product rendering ---------- */

  function addButtonLabel(product, stock) {
    if (stock.kind === 'out') {
      return { text: 'Out of stock', aria: product.name + ' is out of stock', disabled: true };
    }
    return { text: 'Add to cart', aria: 'Add ' + product.name + ' to cart', disabled: false };
  }

  function skeletonMarkup() {
    var card = '<article class="product-card skeleton" aria-hidden="true">' +
      '<div class="skeleton-art"></div>' +
      '<div class="product-body">' +
      '<div class="skeleton-line w-60"></div>' +
      '<div class="skeleton-line w-90"></div>' +
      '<div class="skeleton-line w-75"></div>' +
      '<div class="product-foot"><div class="skeleton-line w-30 tall"></div><div class="skeleton-pill"></div></div>' +
      '</div></article>';
    return new Array(6).fill(card).join('');
  }

  function collectionEmptyMarkup() {
    return '<div class="collection-empty">' +
      '<div class="collection-empty-art" aria-hidden="true"><svg viewBox="0 0 64 64" focusable="false"><use href="#glyph-star"></use></svg></div>' +
      '<h3>The shelves are being restocked.</h3>' +
      '<p>No products are available right now. Try refreshing in a moment.</p>' +
      '<button type="button" class="btn btn-outline btn-small" data-action="retry-products">Refresh</button>' +
      '</div>';
  }

  function productCardMarkup(product, index) {
    var stock = stockState(product);
    var add = addButtonLabel(product, stock);
    var glyph = glyphFor(product);
    var art = artClassForIndex(index);
    var disabledAttr = add.disabled ? ' disabled' : '';
    return '<article class="product-card" data-product-id="' + escapeHtml(product.id) + '" style="--i:' + index + '">' +
      '<div class="product-art ' + art + '">' +
      '<span class="stock-badge ' + stock.kind + '">' + escapeHtml(stock.label) + '</span>' +
      '<svg class="art-glyph" viewBox="0 0 64 64" aria-hidden="true" focusable="false"><use href="#' + glyph + '"></use></svg>' +
      '<span class="art-index" aria-hidden="true">' + String(index + 1).padStart(2, '0') + '</span>' +
      '</div>' +
      '<div class="product-body">' +
      '<h3 class="product-name">' + escapeHtml(product.name) + '</h3>' +
      '<p class="product-desc">' + escapeHtml(product.description) + '</p>' +
      '<div class="product-foot">' +
      '<span class="product-price">' + escapeHtml(formatMoney(product.priceCents, product.currency)) + '</span>' +
      '<button type="button" class="add-btn" data-action="add" data-product-id="' + escapeHtml(product.id) + '" aria-label="' + escapeHtml(add.aria) + '"' + disabledAttr + '>' +
      '<svg class="icon" aria-hidden="true"><use href="#icon-plus"></use></svg>' +
      '<span class="add-label">' + escapeHtml(add.text) + '</span>' +
      '</button>' +
      '</div></div></article>';
  }

  function syncAddButtons() {
    if (!els.productGrid) return;
    var buttons = els.productGrid.querySelectorAll('.add-btn');
    Array.prototype.forEach.call(buttons, function (button) {
      var productId = button.getAttribute('data-product-id') || '';
      var product = productById(productId);
      if (!product) return;
      var stock = stockState(product);
      var add = addButtonLabel(product, stock);
      button.disabled = add.disabled || state.checkingOut;
      button.removeAttribute('aria-disabled');
      button.setAttribute('aria-label', add.aria);
      var label = button.querySelector('.add-label');
      if (label) label.textContent = add.text;
    });
  }

  function renderProducts() {
    var grid = els.productGrid;
    if (!grid) return;
    grid.setAttribute('aria-busy', state.productsLoading ? 'true' : 'false');
    if (state.productsLoading) {
      els.gridError.hidden = true;
      grid.innerHTML = skeletonMarkup();
      return;
    }
    if (state.productsError) {
      grid.innerHTML = '';
      els.gridError.hidden = false;
      els.gridErrorMessage.textContent = state.productsError;
      return;
    }
    els.gridError.hidden = true;
    if (state.products.length === 0) {
      grid.innerHTML = collectionEmptyMarkup();
      return;
    }
    grid.innerHTML = state.products.map(function (product, index) {
      return productCardMarkup(product, index);
    }).join('');
    syncAddButtons();
  }

  /* ---------- cart rendering ---------- */

  function cartItemMarkup(product, quantity) {
    var stock = stockState(product);
    var incDisabled = state.checkingOut || quantity >= MAX_ITEM_QUANTITY;
    var decDisabled = state.checkingOut || quantity <= 1;
    var removeDisabled = state.checkingOut;
    var unitText = formatMoney(product.priceCents, product.currency) + ' each';
    if (product.available <= 0) unitText += ' \u00b7 currently out of stock';
    else if (quantity > product.available) unitText += ' \u00b7 only ' + product.available + ' in stock';
    else if (stock.kind === 'low') unitText += ' \u00b7 only ' + stock.available + ' left';
    var incLabel = quantity >= MAX_ITEM_QUANTITY
      ? 'Increase quantity of ' + product.name + ' (limit ' + MAX_ITEM_QUANTITY + ' per item)'
      : 'Increase quantity of ' + product.name;
    var decLabel = quantity <= 1
      ? 'Decrease quantity of ' + product.name + ' (use remove to delete)'
      : 'Decrease quantity of ' + product.name;
    var id = escapeHtml(product.id);
    return '<li class="cart-item" data-product-id="' + id + '">' +
      '<div class="cart-thumb ' + artClassForProduct(product.id) + '" aria-hidden="true"><svg viewBox="0 0 64 64" focusable="false"><use href="#' + glyphFor(product) + '"></use></svg></div>' +
      '<div class="cart-item-main">' +
      '<div class="cart-item-row">' +
      '<p class="cart-item-name">' + escapeHtml(product.name) + '</p>' +
      '<button type="button" class="cart-remove" data-action="remove" data-product-id="' + id + '" aria-label="Remove ' + escapeHtml(product.name) + ' from cart"' + (removeDisabled ? ' disabled' : '') + '>' +
      '<svg class="icon" aria-hidden="true"><use href="#icon-close"></use></svg></button>' +
      '</div>' +
      '<p class="cart-item-unit">' + escapeHtml(unitText) + '</p>' +
      '<div class="stepper" role="group" aria-label="Quantity for ' + escapeHtml(product.name) + '">' +
      '<button type="button" class="stepper-btn" data-action="decrement" data-product-id="' + id + '" aria-label="' + escapeHtml(decLabel) + '"' + (decDisabled ? ' disabled' : '') + '>' +
      '<svg class="icon" aria-hidden="true"><use href="#icon-minus"></use></svg></button>' +
      '<span class="stepper-qty" aria-live="polite">' + quantity + '</span>' +
      '<button type="button" class="stepper-btn" data-action="increment" data-product-id="' + id + '" aria-label="' + escapeHtml(incLabel) + '"' + (incDisabled ? ' disabled' : '') + '>' +
      '<svg class="icon" aria-hidden="true"><use href="#icon-plus"></use></svg></button>' +
      '</div>' +
      '</div>' +
      '<div class="cart-line-total">' + escapeHtml(formatMoney(product.priceCents * quantity, product.currency)) + '</div>' +
      '</li>';
  }

  function cartMarkup() {
    var lines = knownCartLines();
    if (lines.length === 0) {
      return '<div class="cart-empty">' +
        '<div class="cart-empty-art" aria-hidden="true"><svg viewBox="0 0 64 64" focusable="false"><use href="#glyph-star"></use></svg></div>' +
        '<p class="cart-empty-title">Your cart is quiet.</p>' +
        '<p class="cart-empty-copy">Add a few good things from the collection and they&rsquo;ll wait for you here.</p>' +
        '<button type="button" class="btn btn-outline btn-small" data-action="browse">Browse the collection</button>' +
        '</div>';
    }
    return '<ul class="cart-items" role="list">' + lines.map(function (line) {
      return cartItemMarkup(line.product, line.item.quantity);
    }).join('') + '</ul>';
  }

  function restoreCartFocus() {
    var target = pendingCartFocus;
    if (!target) return;
    pendingCartFocus = null;
    var buttons = Array.prototype.slice.call(els.cartItems.querySelectorAll('button[data-action]'));
    function find(action) {
      for (var i = 0; i < buttons.length; i += 1) {
        var button = buttons[i];
        if (button.getAttribute('data-action') !== action) continue;
        if (target.productId && button.getAttribute('data-product-id') !== target.productId) continue;
        return button;
      }
      return null;
    }
    var el = find(target.action);
    if (el && el.disabled) {
      var alt = target.action === 'increment' ? 'decrement' : (target.action === 'decrement' ? 'increment' : 'remove');
      el = find(alt);
    }
    if (!el && target.action === 'remove') {
      for (var i = 0; i < buttons.length; i += 1) {
        if (buttons[i].getAttribute('data-action') === 'remove') { el = buttons[i]; break; }
      }
    }
    if (!el) el = buttons[0] || els.cartHeading || null;
    if (el && typeof el.focus === 'function') el.focus({ preventScroll: true });
  }

  function renderCart() {
    if (!els.cartToggle) return;
    var count = cartCount();
    els.cartCount.textContent = String(count);
    els.cartCount.hidden = count === 0;
    els.cartToggle.setAttribute('aria-label', count === 0 ? 'Open cart, empty' : 'Open cart, ' + count + ' item' + (count === 1 ? '' : 's'));

    els.cartNote.hidden = !state.cartNotice;
    els.cartNote.textContent = state.cartNotice;

    var loadingCart = !state.productsLoaded && state.productsLoading && state.cart.length > 0;
    if (loadingCart) {
      els.cartItems.innerHTML = '<div class="cart-loading" role="status"><span class="mini-spinner" aria-hidden="true"></span><p>Updating your cart&hellip;</p></div>';
      els.cartTotal.textContent = '\u2014';
      els.checkoutButton.disabled = true;
      els.checkoutButton.classList.remove('is-loading');
      els.checkoutButton.setAttribute('aria-busy', 'false');
      els.checkoutLabel.textContent = 'Loading cart\u2026';
      els.checkoutError.hidden = true;
      els.checkoutError.textContent = '';
      return;
    }

    var lines = knownCartLines();
    var empty = lines.length === 0;
    els.cartItems.innerHTML = cartMarkup();

    var total = lines.reduce(function (sum, line) { return sum + line.product.priceCents * line.item.quantity; }, 0);
    var currency = lines.length > 0 ? lines[0].product.currency : 'USD';
    els.cartTotal.textContent = formatMoney(empty ? 0 : total, currency);

    if (els.emailInput.value !== state.email) els.emailInput.value = state.email;

    var busy = state.checkingOut;
    els.checkoutButton.disabled = empty || busy;
    els.checkoutButton.classList.toggle('is-loading', busy);
    els.checkoutButton.setAttribute('aria-busy', busy ? 'true' : 'false');
    els.checkoutLabel.textContent = busy ? 'Placing order\u2026' : (empty ? 'Your cart is empty' : 'Checkout \u00b7 ' + formatMoney(total, currency));

    els.checkoutError.hidden = !state.checkoutError;
    els.checkoutError.textContent = state.checkoutError;

    restoreCartFocus();
    syncAddButtons();
  }

  /* ---------- catalog loading ---------- */

  async function loadProducts(options) {
    var silent = Boolean(options && options.silent);
    if (!silent) {
      state.productsLoading = true;
      state.productsError = '';
      renderProducts();
      renderCart();
    }
    try {
      var response = await fetch(apiUrl('/api/products'), { headers: { Accept: 'application/json' }, cache: 'no-store' });
      var payload = await readJson(response);
      if (!response.ok || !payload || !Array.isArray(payload.products)) {
        var message = payload && typeof payload.message === 'string' && payload.message ? payload.message : 'The collection could not be loaded.';
        throw new Error(message);
      }
      state.products = payload.products.filter(isValidProduct).map(normalizeProduct);
      state.productsLoaded = true;
      state.productsLoading = false;
      state.productsError = '';
      reconcileCart();
      renderProducts();
      renderCart();
      var count = state.products.length;
      var status = count === 0 ? 'No products are available right now.' : count + ' product' + (count === 1 ? '' : 's') + ' loaded.';
      if (els.collectionStatus && els.collectionStatus.textContent !== status) els.collectionStatus.textContent = status;
      return true;
    } catch (error) {
      state.productsLoading = false;
      if (silent) return false;
      state.productsError = error instanceof Error && error.message ? error.message : 'The collection could not be loaded.';
      renderProducts();
      renderCart();
      return false;
    }
  }

  function refreshProductsQuietly() {
    return loadProducts({ silent: true });
  }

  async function refreshProductsManually() {
    if (state.refreshing) return;
    state.refreshing = true;
    els.refreshButton.disabled = true;
    els.refreshButton.classList.add('is-refreshing');
    var wasLoaded = state.productsLoaded;
    var ok = await loadProducts({ silent: wasLoaded });
    state.refreshing = false;
    els.refreshButton.disabled = false;
    els.refreshButton.classList.remove('is-refreshing');
    if (wasLoaded) {
      showToast(ok ? 'Availability refreshed.' : "Couldn't refresh availability. Please try again.");
    }
  }

  /* ---------- cart mutations ---------- */

  function clearCheckoutError() {
    state.checkoutError = '';
    if (els.checkoutError) {
      els.checkoutError.hidden = true;
      els.checkoutError.textContent = '';
    }
    if (els.emailInput) els.emailInput.classList.remove('is-invalid');
  }

  function focusCheckoutError() {
    if (!state.checkoutError || !els.checkoutError) return;
    els.checkoutError.hidden = false;
    els.checkoutError.textContent = state.checkoutError;
    try { els.checkoutError.focus({ preventScroll: false }); } catch (_error) { /* ignore */ }
  }

  function cartChanged() {
    state.cartNotice = '';
    clearCheckoutError();
    saveCart();
    renderCart();
  }

  function addToCart(productId) {
    if (state.checkingOut) return;
    var product = productById(productId);
    if (!product) return;
    var stock = stockState(product);
    if (stock.kind === 'out') {
      showToast(product.name + ' is out of stock.');
      return;
    }
    var existing = null;
    for (var i = 0; i < state.cart.length; i += 1) {
      if (state.cart[i].productId === productId) { existing = state.cart[i]; break; }
    }
    var current = existing ? existing.quantity : 0;
    if (current >= MAX_ITEM_QUANTITY) {
      showToast(itemLimitMessage(product));
      return;
    }
    if (existing) existing.quantity += 1;
    else state.cart.push({ productId: productId, quantity: 1 });
    cartChanged();
    showToast(product.name + ' added to cart.');
  }

  function incrementCartItem(productId) {
    if (state.checkingOut) return;
    var product = productById(productId);
    var item = null;
    for (var i = 0; i < state.cart.length; i += 1) {
      if (state.cart[i].productId === productId) { item = state.cart[i]; break; }
    }
    if (!product || !item) return;
    if (item.quantity >= MAX_ITEM_QUANTITY) {
      showToast(itemLimitMessage(product));
      return;
    }
    item.quantity += 1;
    pendingCartFocus = { action: 'increment', productId: productId };
    cartChanged();
  }

  function decrementCartItem(productId) {
    if (state.checkingOut) return;
    var item = null;
    for (var i = 0; i < state.cart.length; i += 1) {
      if (state.cart[i].productId === productId) { item = state.cart[i]; break; }
    }
    if (!item || item.quantity <= 1) return;
    item.quantity -= 1;
    pendingCartFocus = { action: 'decrement', productId: productId };
    cartChanged();
  }

  function removeCartItem(productId) {
    if (state.checkingOut) return;
    var product = productById(productId);
    var before = state.cart.length;
    state.cart = state.cart.filter(function (entry) { return entry.productId !== productId; });
    if (state.cart.length === before) return;
    pendingCartFocus = { action: 'remove', productId: productId };
    cartChanged();
    // While the mobile drawer covers the page, the cart itself is the feedback; a toast would cover the checkout button.
    if (product && !(isMobileLayout() && cartOpen)) showToast(product.name + ' removed from cart.');
  }

  /* ---------- mobile drawer ---------- */

  function isMobileLayout() {
    return Boolean(mobileQuery && mobileQuery.matches);
  }

  function syncCartDrawer() {
    if (!els.cartPanel || !els.cartToggle) return;
    var mobile = isMobileLayout();
    var open = mobile && cartOpen;
    document.body.classList.toggle('cart-open', open);
    els.cartToggle.setAttribute('aria-expanded', String(open));
    if ('inert' in els.cartPanel) els.cartPanel.inert = mobile && !cartOpen;
  }

  function focusCartOnDesktop() {
    if (els.cartPanel && typeof els.cartPanel.scrollIntoView === 'function') {
      els.cartPanel.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
    if (els.cartHeading && typeof els.cartHeading.focus === 'function') els.cartHeading.focus({ preventScroll: true });
  }

  function openCart() {
    if (!isMobileLayout()) { focusCartOnDesktop(); return; }
    // The drawer shows the cart itself; clear any lingering add-to-cart toast so it cannot cover the checkout button.
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    if (els.toast) els.toast.classList.remove('is-visible');
    cartOpen = true;
    state.lastFocusBeforeCart = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    syncCartDrawer();
    if (els.cartClose) els.cartClose.focus({ preventScroll: true });
  }

  function closeCart(options) {
    var restoreFocus = !options || options.restoreFocus !== false;
    if (!cartOpen) {
      if (!isMobileLayout()) syncCartDrawer();
      return;
    }
    cartOpen = false;
    syncCartDrawer();
    if (restoreFocus) {
      var target = state.lastFocusBeforeCart && document.contains(state.lastFocusBeforeCart) ? state.lastFocusBeforeCart : els.cartToggle;
      if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
    }
    state.lastFocusBeforeCart = null;
  }

  function browseCollection() {
    closeCart({ restoreFocus: false });
    if (els.collection) {
      if (typeof els.collection.scrollIntoView === 'function') {
        els.collection.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
      }
    }
    if (els.collectionTitle && typeof els.collectionTitle.focus === 'function') els.collectionTitle.focus({ preventScroll: true });
  }

  /* ---------- receipt ---------- */

  function renderReceipt(order) {
    state.receipt = order;
    var currency = typeof order.currency === 'string' && order.currency ? order.currency : 'USD';
    var items = Array.isArray(order.items) ? order.items : [];
    if (els.receiptId) els.receiptId.textContent = String(order.id || '');
    if (els.receiptStatus) els.receiptStatus.textContent = order.status === 'paid' ? 'Paid' : String(order.status || '');
    if (els.receiptPaymentRef) els.receiptPaymentRef.textContent = order.paymentReference ? String(order.paymentReference) : '\u2014';
    if (els.receiptEmail) els.receiptEmail.textContent = order.customerEmail ? String(order.customerEmail) : 'guest@example.com';
    if (els.receiptDate) els.receiptDate.textContent = formatDateTime(order.createdAt);
    if (els.receiptTotal) els.receiptTotal.textContent = formatMoney(Number(order.totalCents) || 0, currency);
    if (els.receiptItems) {
      els.receiptItems.innerHTML = items.map(function (item) {
        var quantity = Math.max(0, Math.trunc(Number(item.quantity) || 0));
        var unit = Math.max(0, Math.trunc(Number(item.unitPriceCents) || 0));
        return '<li><div><span class="receipt-item-name">' + escapeHtml(item.name || 'Item') + '</span>' +
          '<span class="receipt-item-meta">' + quantity + ' \u00d7 ' + escapeHtml(formatMoney(unit, currency)) + '</span></div>' +
          '<span class="receipt-item-total">' + escapeHtml(formatMoney(unit * quantity, currency)) + '</span></li>';
      }).join('');
    }
  }

  function openReceipt() {
    var dialog = els.receiptDialog;
    if (!dialog) return;
    document.body.classList.add('dialog-open');
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  }

  function closeReceipt() {
    var dialog = els.receiptDialog;
    if (!dialog) return;
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
      handleReceiptClosed();
    }
  }

  function handleReceiptClosed() {
    document.body.classList.remove('dialog-open');
    state.receipt = null;
    var target = receiptFocusTarget === 'collection' ? els.collectionTitle : els.cartToggle;
    receiptFocusTarget = 'cart';
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  }

  function continueShopping() {
    receiptFocusTarget = 'collection';
    closeReceipt();
    if (els.collection && typeof els.collection.scrollIntoView === 'function') {
      els.collection.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
  }

  async function copyOrderNumber() {
    var order = state.receipt;
    if (!order || !order.id) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(order.id));
        showToast('Order number copied.');
        return;
      }
    } catch (_error) { /* clipboard can be blocked on insecure origins */ }
    showToast('Copy is unavailable here \u2014 select the order number to copy it.');
  }

  /* ---------- checkout ---------- */

  function buildCheckoutSignature() {
    var items = state.cart.map(function (item) {
      return { productId: item.productId, quantity: item.quantity };
    }).sort(function (a, b) { return a.productId.localeCompare(b.productId); });
    return JSON.stringify({ items: items, email: state.email.trim().toLowerCase() });
  }

  function checkoutErrorMessage(status, data) {
    var code = data && typeof data.error === 'string' ? data.error : '';
    var serverMessage = data && typeof data.message === 'string' ? data.message : '';
    if (status === 409 || code === 'INSUFFICIENT_STOCK') {
      return "Some items in your cart just ran low on stock. We've refreshed availability \u2014 please review your quantities and try again.";
    }
    if (status === 402 || code === 'PAYMENT_DECLINED') {
      return "Your payment was declined. You haven't been charged and your cart is still here \u2014 try again when you're ready.";
    }
    if (code === 'PRODUCT_NOT_FOUND') {
      return "One or more items are no longer available. We've refreshed the collection \u2014 please review your cart.";
    }
    if (code === 'VALIDATION_ERROR') {
      return serverMessage ? 'Please check your order details: ' + serverMessage : 'Please check your order details and try again.';
    }
    if (code === 'INVENTORY_CONFIRM_ERROR') {
      return "Your payment went through, but we couldn't confirm the order. Please contact support with your cart details before trying again.";
    }
    if (code === 'PAYMENT_SERVICE_ERROR') {
      return "The payment service is taking a moment. Your cart is safe \u2014 please try again shortly.";
    }
    if (code === 'INVENTORY_SERVICE_ERROR') {
      return "The inventory service is taking a moment. Your cart is safe \u2014 please try again shortly.";
    }
    if (status === 429) {
      return 'We are handling a lot of orders right now. Please wait a moment and try again.';
    }
    return "Something went wrong while placing your order. Your cart is safe \u2014 please try again.";
  }

  async function handlePaidOrder(order) {
    state.pendingCheckout = null;
    state.cart = [];
    state.cartNotice = '';
    state.email = '';
    state.checkoutError = '';
    state.checkingOut = false;
    saveCart();
    closeCart({ restoreFocus: false });
    renderCart();
    renderReceipt(order);
    openReceipt();
    await refreshProductsQuietly();
    renderCart();
  }

  async function submitCheckout() {
    if (state.checkingOut) return;
    if (state.cart.length === 0) {
      state.checkoutError = 'Your cart is empty. Add something from the collection first.';
      renderCart();
      focusCheckoutError();
      return;
    }
    var email = state.email.trim();
    if (email !== '' && !EMAIL_PATTERN.test(email)) {
      els.emailInput.classList.add('is-invalid');
      state.checkoutError = 'Please enter a valid email address, or leave the field blank.';
      renderCart();
      els.emailInput.focus();
      return;
    }
    els.emailInput.classList.remove('is-invalid');

    var signature = buildCheckoutSignature();
    if (!state.pendingCheckout || state.pendingCheckout.signature !== signature) {
      state.pendingCheckout = { key: newIdempotencyKey(), signature: signature };
    }

    state.checkingOut = true;
    state.cartNotice = '';
    state.checkoutError = '';
    renderCart();

    var payload = {
      items: state.cart.map(function (item) { return { productId: item.productId, quantity: item.quantity }; }),
      idempotencyKey: state.pendingCheckout.key
    };
    if (email !== '') payload.customerEmail = email;

    var response = null;
    try {
      response = await fetch(apiUrl('/api/checkout'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (_error) {
      // Network failure: keep the same idempotency key so a retry recovers an order that was actually placed.
      state.checkingOut = false;
      state.checkoutError = "We couldn't reach Northstar Supply. Your cart is safe \u2014 check your connection and try again.";
      renderCart();
      focusCheckoutError();
      return;
    }

    var data = await readJson(response);
    state.checkingOut = false;
    // Any HTTP response settles this key; a fresh attempt gets a fresh key.
    state.pendingCheckout = null;

    if (response.ok && data && data.order && typeof data.order === 'object') {
      var order = data.order;
      if (order.status === 'paid') {
        await handlePaidOrder(order);
        return;
      }
      // Idempotent replay of an order that previously failed or never completed.
      state.checkoutError = "That checkout attempt didn't complete. Your cart is still here \u2014 please try again.";
      await refreshProductsQuietly();
      renderCart();
      focusCheckoutError();
      return;
    }

    var code = data && typeof data.error === 'string' ? data.error : '';
    state.checkoutError = checkoutErrorMessage(response.status, data);
    if (response.status === 409 || response.status >= 500 || code === 'PRODUCT_NOT_FOUND') {
      await refreshProductsQuietly();
    }
    renderCart();
    focusCheckoutError();
  }

  /* ---------- events ---------- */

  function onProductGridClick(event) {
    if (!(event.target instanceof Element)) return;
    var button = event.target.closest('button[data-action]');
    if (!button) return;
    var action = button.getAttribute('data-action');
    if (action === 'retry-products') { void refreshProductsManually(); return; }
    if (action !== 'add' || button.disabled) return;
    var productId = button.getAttribute('data-product-id') || '';
    addToCart(productId);
  }

  function onCartClick(event) {
    if (!(event.target instanceof Element)) return;
    var button = event.target.closest('button[data-action]');
    if (!button || button.disabled) return;
    var action = button.getAttribute('data-action');
    var productId = button.getAttribute('data-product-id') || '';
    if (action === 'increment') incrementCartItem(productId);
    else if (action === 'decrement') decrementCartItem(productId);
    else if (action === 'remove') removeCartItem(productId);
    else if (action === 'browse') browseCollection();
  }

  function onEmailInput() {
    state.email = els.emailInput.value;
    els.emailInput.classList.remove('is-invalid');
    if (state.checkoutError) {
      state.checkoutError = '';
      els.checkoutError.hidden = true;
      els.checkoutError.textContent = '';
    }
  }

  function handleLayoutChange() {
    if (!isMobileLayout()) cartOpen = false;
    syncCartDrawer();
  }

  function bindEvents() {
    els.cartToggle.addEventListener('click', function () {
      if (isMobileLayout()) {
        if (cartOpen) closeCart();
        else openCart();
      } else {
        focusCartOnDesktop();
      }
    });
    els.cartClose.addEventListener('click', function () { closeCart(); });
    els.cartOverlay.addEventListener('click', function () { closeCart(); });
    document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (els.receiptDialog && els.receiptDialog.open) return; // the dialog handles its own Escape
      if (cartOpen) {
        event.preventDefault();
        closeCart();
      }
    });
    if (mobileQuery) {
      if (typeof mobileQuery.addEventListener === 'function') mobileQuery.addEventListener('change', handleLayoutChange);
      else if (typeof mobileQuery.addListener === 'function') mobileQuery.addListener(handleLayoutChange);
    }
    els.productGrid.addEventListener('click', onProductGridClick);
    els.gridError.addEventListener('click', function (event) {
      if (event.target instanceof Element && event.target.closest('button[data-action="retry-products"]')) {
        void refreshProductsManually();
      }
    });
    els.refreshButton.addEventListener('click', function () { void refreshProductsManually(); });
    els.cartItems.addEventListener('click', onCartClick);
    els.checkoutForm.addEventListener('submit', function (event) {
      event.preventDefault();
      void submitCheckout();
    });
    els.emailInput.addEventListener('input', onEmailInput);
    els.receiptClose.addEventListener('click', function () { receiptFocusTarget = 'cart'; closeReceipt(); });
    els.receiptContinue.addEventListener('click', continueShopping);
    els.receiptCopy.addEventListener('click', function () { void copyOrderNumber(); });
    els.receiptDialog.addEventListener('close', handleReceiptClosed);
    els.receiptDialog.addEventListener('cancel', function () { receiptFocusTarget = 'cart'; });
    els.receiptDialog.addEventListener('click', function (event) {
      if (event.target === els.receiptDialog) { receiptFocusTarget = 'cart'; closeReceipt(); }
    });
  }

  /* ---------- init ---------- */

  function cacheElements() {
    [
      'cart-toggle', 'cart-count', 'cart-panel', 'cart-overlay', 'cart-close', 'cart-heading', 'cart-items', 'cart-note',
      'cart-total', 'checkout-form', 'checkout-button', 'checkout-label', 'checkout-error', 'customer-email',
      'product-grid', 'grid-error', 'grid-error-message', 'collection-status', 'collection-title', 'collection',
      'refresh-products', 'receipt-dialog', 'receipt-close', 'receipt-continue', 'receipt-copy', 'receipt-id',
      'receipt-status', 'receipt-payment-ref', 'receipt-email', 'receipt-date', 'receipt-items', 'receipt-total',
      'toast', 'year'
    ].forEach(function (id) {
      els[id.replace(/-([a-z])/g, function (_match, letter) { return letter.toUpperCase(); })] = byId(id);
    });
    els.emailInput = els.customerEmail;
    els.refreshButton = els.refreshProducts;
  }

  function init() {
    cacheElements();
    mobileQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 1040px)') : null;
    state.cart = loadStoredCart();
    if (els.year) els.year.textContent = String(new Date().getFullYear());
    bindEvents();
    syncCartDrawer();
    renderProducts();
    renderCart();
    void loadProducts();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // Test seam for the Vitest suite (plain browser loads never define `module`).
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { resolveApiBaseUrl: resolveApiBaseUrl, readApiBaseUrl: readApiBaseUrl, buildApiUrl: buildApiUrl };
  }
})();

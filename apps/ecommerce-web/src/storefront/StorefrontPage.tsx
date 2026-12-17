import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import { apiUrl } from '../config';
import { Hero, HowItWorks, StorefrontFooter, Topbar } from '../components/StorefrontChrome';
import SvgSprite from '../components/SvgSprite';
import {
  EMAIL_PATTERN,
  MAX_ITEM_QUANTITY,
  TOAST_MS,
  addButtonLabel,
  artClassForIndex,
  artClassForProduct,
  buildCheckoutPayload,
  buildCheckoutSignature,
  cartCount,
  cartItemUnitText,
  cartTotalCents,
  checkoutErrorMessage,
  formatDateTime,
  formatMoney,
  glyphFor,
  isValidProduct,
  itemLimitMessage,
  knownCartLines,
  loadStoredCart,
  newIdempotencyKey,
  normalizeProduct,
  parseCheckoutOrder,
  productById,
  readJson,
  reconcileCart,
  saveCart,
  stockState,
} from './logic';
import type { CartFocusTarget, CartItem, CheckoutOrder, Product } from './logic';

interface PendingCheckout {
  key: string;
  signature: string;
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function StorefrontPage() {
  const [products, setProducts] = useState<Product[]>([]);
  const [productsLoaded, setProductsLoaded] = useState(false);
  const [productsLoading, setProductsLoading] = useState(true);
  const [productsError, setProductsError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [collectionStatus, setCollectionStatus] = useState('');
  const [cartState, setCartState] = useState<CartItem[]>(() => loadStoredCart());
  const [cartNotice, setCartNotice] = useState('');
  const [email, setEmail] = useState('');
  const [emailInvalid, setEmailInvalid] = useState(false);
  const [checkingOut, setCheckingOut] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');
  const [errorFocusTick, setErrorFocusTick] = useState(0);
  const [receipt, setReceipt] = useState<CheckoutOrder | null>(null);
  const [toastMessage, setToastMessage] = useState('');
  const [toastVisible, setToastVisible] = useState(false);
  const [cartOpen, setCartOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 1040px)').matches,
  );

  const cartRef = useRef<CartItem[]>(cartState);
  const cartItemsRef = useRef<HTMLDivElement>(null);
  const cartToggleRef = useRef<HTMLButtonElement>(null);
  const cartPanelRef = useRef<HTMLElement>(null);
  const cartHeadingRef = useRef<HTMLHeadingElement>(null);
  const cartCloseRef = useRef<HTMLButtonElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const cartErrorRef = useRef<HTMLDivElement>(null);
  const collectionRef = useRef<HTMLElement>(null);
  const collectionTitleRef = useRef<HTMLHeadingElement>(null);
  const receiptDialogRef = useRef<HTMLDialogElement>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastFocusBeforeCartRef = useRef<HTMLElement | null>(null);
  const pendingCartFocusRef = useRef<CartFocusTarget | null>(null);
  const pendingCheckoutRef = useRef<PendingCheckout | null>(null);
  const checkoutInFlightRef = useRef(false);
  const refreshingRef = useRef(false);
  const productsLoadedRef = useRef(false);
  const receiptFocusTargetRef = useRef<'cart' | 'collection'>('cart');
  const startedRef = useRef(false);

  /* ---------- toast ---------- */

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    setToastVisible(true);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = null;
      setToastVisible(false);
    }, TOAST_MS);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    },
    [],
  );

  /* ---------- responsive layout and body classes ---------- */

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(max-width: 1040px)');
    const handleChange = () => {
      const mobile = query.matches;
      setIsMobile(mobile);
      if (!mobile) setCartOpen(false);
    };
    setIsMobile(query.matches);
    if (typeof query.addEventListener === 'function') query.addEventListener('change', handleChange);
    else if (typeof query.addListener === 'function') query.addListener(handleChange);
    return () => {
      if (typeof query.removeEventListener === 'function') query.removeEventListener('change', handleChange);
      else if (typeof query.removeListener === 'function') query.removeListener(handleChange);
    };
  }, []);

  useEffect(() => {
    document.body.classList.toggle('cart-open', isMobile && cartOpen);
    return () => {
      document.body.classList.remove('cart-open');
    };
  }, [isMobile, cartOpen]);

  useEffect(
    () => () => {
      document.body.classList.remove('cart-open');
      document.body.classList.remove('dialog-open');
    },
    [],
  );

  /* ---------- catalog loading ---------- */

  const loadProducts = useCallback(async (silent: boolean): Promise<boolean> => {
    if (!silent) {
      setProductsLoading(true);
      setProductsError('');
    }
    try {
      const response = await fetch(apiUrl('/api/products'), { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const payload = await readJson(response);
      const record = payload && typeof payload === 'object' ? (payload as { products?: unknown; message?: unknown }) : null;
      if (!response.ok || !record || !Array.isArray(record.products)) {
        const message =
          record && typeof record.message === 'string' && record.message ? record.message : 'The collection could not be loaded.';
        throw new Error(message);
      }
      const nextProducts = record.products.filter(isValidProduct).map(normalizeProduct);
      const reconciled = reconcileCart(cartRef.current, nextProducts);
      if (reconciled.changed) {
        cartRef.current = reconciled.cart;
        setCartState(reconciled.cart);
        saveCart(reconciled.cart);
        setCartNotice('We adjusted your cart to match current stock.');
      }
      setProducts(nextProducts);
      productsLoadedRef.current = true;
      setProductsLoaded(true);
      setProductsLoading(false);
      setProductsError('');
      const count = nextProducts.length;
      setCollectionStatus(count === 0 ? 'No products are available right now.' : count + ' product' + (count === 1 ? '' : 's') + ' loaded.');
      return true;
    } catch (error) {
      setProductsLoading(false);
      if (silent) return false;
      setProductsError(error instanceof Error && error.message ? error.message : 'The collection could not be loaded.');
      return false;
    }
  }, []);

  const refreshProductsManually = useCallback(async () => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    const wasLoaded = productsLoadedRef.current;
    const ok = await loadProducts(wasLoaded);
    refreshingRef.current = false;
    setRefreshing(false);
    if (wasLoaded) {
      showToast(ok ? 'Availability refreshed.' : "Couldn't refresh availability. Please try again.");
    }
  }, [loadProducts, showToast]);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    void loadProducts(false);
  }, [loadProducts]);

  /* ---------- cart helpers ---------- */

  const commitCart = useCallback((next: CartItem[]) => {
    cartRef.current = next;
    setCartState(next);
    saveCart(next);
    setCartNotice('');
    setCheckoutError('');
    setEmailInvalid(false);
  }, []);

  const addToCart = useCallback(
    (productId: string) => {
      if (checkoutInFlightRef.current) return;
      const product = productById(products, productId);
      if (!product) return;
      const stock = stockState(product);
      if (stock.kind === 'out') {
        showToast(product.name + ' is out of stock.');
        return;
      }
      const cart = cartRef.current;
      const existing = cart.find((item) => item.productId === productId) ?? null;
      const current = existing ? existing.quantity : 0;
      if (current >= MAX_ITEM_QUANTITY) {
        showToast(itemLimitMessage(product));
        return;
      }
      const next = existing
        ? cart.map((item) => (item.productId === productId ? { ...item, quantity: item.quantity + 1 } : item))
        : [...cart, { productId, quantity: 1 }];
      commitCart(next);
      showToast(product.name + ' added to cart.');
    },
    [products, commitCart, showToast],
  );

  const incrementCartItem = useCallback(
    (productId: string) => {
      if (checkoutInFlightRef.current) return;
      const cart = cartRef.current;
      const product = productById(products, productId);
      const item = cart.find((entry) => entry.productId === productId) ?? null;
      if (!product || !item) return;
      if (item.quantity >= MAX_ITEM_QUANTITY) {
        showToast(itemLimitMessage(product));
        return;
      }
      pendingCartFocusRef.current = { action: 'increment', productId };
      commitCart(cart.map((entry) => (entry.productId === productId ? { ...entry, quantity: entry.quantity + 1 } : entry)));
    },
    [products, commitCart, showToast],
  );

  const decrementCartItem = useCallback(
    (productId: string) => {
      if (checkoutInFlightRef.current) return;
      const cart = cartRef.current;
      const item = cart.find((entry) => entry.productId === productId) ?? null;
      if (!item || item.quantity <= 1) return;
      pendingCartFocusRef.current = { action: 'decrement', productId };
      commitCart(cart.map((entry) => (entry.productId === productId ? { ...entry, quantity: entry.quantity - 1 } : entry)));
    },
    [commitCart],
  );

  const removeCartItem = useCallback(
    (productId: string) => {
      if (checkoutInFlightRef.current) return;
      const product = productById(products, productId);
      const before = cartRef.current;
      const next = before.filter((entry) => entry.productId !== productId);
      if (next.length === before.length) return;
      pendingCartFocusRef.current = { action: 'remove', productId };
      commitCart(next);
      // While the mobile drawer covers the page, the cart itself is the feedback; a toast would cover the checkout button.
      if (product && !(isMobile && cartOpen)) showToast(product.name + ' removed from cart.');
    },
    [products, isMobile, cartOpen, commitCart, showToast],
  );

  // Keep keyboard focus on the equivalent stepper or remove button after a cart mutation re-renders.
  useLayoutEffect(() => {
    const target = pendingCartFocusRef.current;
    if (!target) return;
    pendingCartFocusRef.current = null;
    const root = cartItemsRef.current;
    const buttons = root ? Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-action]')) : [];
    const find = (action: string): HTMLButtonElement | null =>
      buttons.find(
        (button) => button.dataset.action === action && (!target.productId || button.dataset.productId === target.productId),
      ) ?? null;
    let el = find(target.action);
    if (el && el.disabled) {
      const alt = target.action === 'increment' ? 'decrement' : target.action === 'decrement' ? 'increment' : 'remove';
      el = find(alt);
    }
    if (!el && target.action === 'remove') {
      el = buttons.find((button) => button.dataset.action === 'remove') ?? null;
    }
    if (!el) el = buttons[0] ?? null;
    if (el) el.focus({ preventScroll: true });
    else cartHeadingRef.current?.focus({ preventScroll: true });
  }, [cartState, products, checkingOut]);

  /* ---------- mobile drawer ---------- */

  const focusCartOnDesktop = useCallback(() => {
    const panel = cartPanelRef.current;
    if (panel && typeof panel.scrollIntoView === 'function') {
      panel.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
    cartHeadingRef.current?.focus({ preventScroll: true });
  }, []);

  const openCart = useCallback(() => {
    if (!isMobile) {
      focusCartOnDesktop();
      return;
    }
    // The drawer shows the cart itself; clear any lingering add-to-cart toast so it cannot cover the checkout button.
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToastVisible(false);
    lastFocusBeforeCartRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setCartOpen(true);
  }, [isMobile, focusCartOnDesktop]);

  const closeCart = useCallback((restoreFocus = true) => {
    setCartOpen(false);
    if (restoreFocus) {
      const previous = lastFocusBeforeCartRef.current;
      const target = previous && document.contains(previous) ? previous : cartToggleRef.current;
      target?.focus({ preventScroll: true });
    }
    lastFocusBeforeCartRef.current = null;
  }, []);

  useEffect(() => {
    if (cartOpen) cartCloseRef.current?.focus({ preventScroll: true });
  }, [cartOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (receiptDialogRef.current && receiptDialogRef.current.open) return; // the dialog handles its own Escape
      if (cartOpen) {
        event.preventDefault();
        closeCart();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [cartOpen, closeCart]);

  const handleCartToggle = useCallback(() => {
    if (isMobile) {
      if (cartOpen) closeCart();
      else openCart();
    } else {
      focusCartOnDesktop();
    }
  }, [isMobile, cartOpen, closeCart, openCart, focusCartOnDesktop]);

  const browseCollection = useCallback(() => {
    closeCart(false);
    const collection = collectionRef.current;
    if (collection && typeof collection.scrollIntoView === 'function') {
      collection.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
    collectionTitleRef.current?.focus({ preventScroll: true });
  }, [closeCart]);

  /* ---------- receipt ---------- */

  useEffect(() => {
    const dialog = receiptDialogRef.current;
    if (!dialog) return;
    if (receipt) {
      document.body.classList.add('dialog-open');
      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    } else {
      document.body.classList.remove('dialog-open');
    }
  }, [receipt]);

  const handleReceiptClosed = useCallback(() => {
    document.body.classList.remove('dialog-open');
    setReceipt(null);
    const target = receiptFocusTargetRef.current === 'collection' ? collectionTitleRef.current : cartToggleRef.current;
    receiptFocusTargetRef.current = 'cart';
    target?.focus({ preventScroll: true });
  }, []);

  const closeReceipt = useCallback(() => {
    const dialog = receiptDialogRef.current;
    if (!dialog) {
      handleReceiptClosed();
      return;
    }
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
      handleReceiptClosed();
    }
  }, [handleReceiptClosed]);

  const continueShopping = useCallback(() => {
    receiptFocusTargetRef.current = 'collection';
    closeReceipt();
    const collection = collectionRef.current;
    if (collection && typeof collection.scrollIntoView === 'function') {
      collection.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
    collectionTitleRef.current?.focus({ preventScroll: true });
  }, [closeReceipt]);

  const copyOrderNumber = useCallback(async () => {
    const order = receipt;
    if (!order || !order.id) return;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(order.id));
        showToast('Order number copied.');
        return;
      }
    } catch {
      /* clipboard can be blocked on insecure origins */
    }
    showToast('Copy is unavailable here. Select the order number to copy it.');
  }, [receipt, showToast]);

  /* ---------- checkout ---------- */

  const focusCheckoutError = useCallback(() => {
    setErrorFocusTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    if (errorFocusTick === 0) return;
    const errorEl = cartErrorRef.current;
    if (errorEl && !errorEl.hidden) errorEl.focus({ preventScroll: false });
  }, [errorFocusTick]);

  const handleEmailChange = useCallback((value: string) => {
    setEmail(value);
    setEmailInvalid(false);
    setCheckoutError((current) => (current ? '' : current));
  }, []);

  const handlePaidOrder = useCallback(
    async (order: CheckoutOrder) => {
      pendingCheckoutRef.current = null;
      checkoutInFlightRef.current = false;
      cartRef.current = [];
      setCartState([]);
      saveCart([]);
      setCartNotice('');
      setEmail('');
      setEmailInvalid(false);
      setCheckoutError('');
      setCheckingOut(false);
      setCartOpen(false);
      lastFocusBeforeCartRef.current = null;
      setReceipt(order);
      await loadProducts(true);
    },
    [loadProducts],
  );

  const submitCheckout = useCallback(async () => {
    if (checkoutInFlightRef.current) return;
    const cart = cartRef.current;
    if (cart.length === 0) {
      setCheckoutError('Your cart is empty. Add something from the collection first.');
      focusCheckoutError();
      return;
    }
    const trimmedEmail = email.trim();
    if (trimmedEmail !== '' && !EMAIL_PATTERN.test(trimmedEmail)) {
      setEmailInvalid(true);
      setCheckoutError('Please enter a valid email address, or leave the field blank.');
      emailInputRef.current?.focus();
      return;
    }
    setEmailInvalid(false);

    const signature = buildCheckoutSignature(cart, email);
    if (!pendingCheckoutRef.current || pendingCheckoutRef.current.signature !== signature) {
      pendingCheckoutRef.current = { key: newIdempotencyKey(), signature };
    }
    const pending = pendingCheckoutRef.current;
    checkoutInFlightRef.current = true;
    setCheckingOut(true);
    setCartNotice('');
    setCheckoutError('');

    const payload = buildCheckoutPayload(cart, email, pending.key);
    let response: Response;
    try {
      response = await fetch(apiUrl('/api/checkout'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      // Network failure: keep the same idempotency key so a retry recovers an order that was actually placed.
      checkoutInFlightRef.current = false;
      setCheckingOut(false);
      setCheckoutError("We couldn't reach Northstar Supply. Your cart is safe. Check your connection and try again.");
      focusCheckoutError();
      return;
    }

    const data = await readJson(response);
    checkoutInFlightRef.current = false;
    setCheckingOut(false);
    // Any HTTP response settles this key; a fresh attempt gets a fresh key.
    pendingCheckoutRef.current = null;

    const order = response.ok && data ? parseCheckoutOrder(data) : null;
    if (order) {
      if (order.status === 'paid') {
        await handlePaidOrder(order);
        return;
      }
      // Idempotent replay of an order that previously failed or never completed.
      setCheckoutError("That checkout attempt didn't complete. Your cart is still here. Please try again.");
      await loadProducts(true);
      focusCheckoutError();
      return;
    }

    const code =
      data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
        ? (data as { error: string }).error
        : '';
    setCheckoutError(checkoutErrorMessage(response.status, data));
    if (response.status === 409 || response.status >= 500 || code === 'PRODUCT_NOT_FOUND') {
      await loadProducts(true);
    }
    focusCheckoutError();
  }, [email, focusCheckoutError, handlePaidOrder, loadProducts]);

  const handleSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void submitCheckout();
    },
    [submitCheckout],
  );

  /* ---------- derived render state ---------- */

  const lines = knownCartLines(products, cartState);
  const count = cartCount(cartState);
  const loadingCart = !productsLoaded && productsLoading && cartState.length > 0;
  const empty = lines.length === 0;
  const totalCents = cartTotalCents(lines);
  const currency = lines.length > 0 ? lines[0].product.currency : 'USD';
  const showCartError = !loadingCart && Boolean(checkoutError);
  const cartTotalText = loadingCart ? '-' : formatMoney(empty ? 0 : totalCents, currency);
  const checkoutLabel = loadingCart
    ? 'Loading cart…'
    : checkingOut
      ? 'Placing order…'
      : empty
        ? 'Your cart is empty'
        : 'Checkout · ' + formatMoney(totalCents, currency);
  const checkoutDisabled = loadingCart || empty || checkingOut;
  const checkoutBusy = !loadingCart && checkingOut;

  return (
    <>
      <SvgSprite />
      <a className="skip-link" href="#collection">
        Skip to the collection
      </a>
      <Topbar
        cartCount={count}
        cartOpen={isMobile && cartOpen}
        onCartToggle={handleCartToggle}
        cartToggleRef={cartToggleRef}
      />
      <main id="top">
        <Hero />
        <div className="shop-layout">
          <section className="collection" id="collection" aria-labelledby="collection-title" ref={collectionRef}>
            <div className="section-head">
              <div>
                <p className="eyebrow eyebrow-dark">The collection</p>
                <h2 id="collection-title" tabIndex={-1} ref={collectionTitleRef}>
                  Ten things worth keeping.
                </h2>
              </div>
              <p className="section-note">
                Small-batch essentials chosen for daily use. Stock comes live from the inventory service, so what you see
                is what is on the shelf.
              </p>
            </div>
            <div className="collection-toolbar">
              <p className="stock-legend">
                <span className="legend-dot legend-dot--in" aria-hidden="true"></span> In stock{' '}
                <span className="legend-dot legend-dot--low" aria-hidden="true"></span> Low stock{' '}
                <span className="legend-dot legend-dot--out" aria-hidden="true"></span> Out of stock
              </p>
              <button
                type="button"
                className={'refresh-btn' + (refreshing ? ' is-refreshing' : '')}
                id="refresh-products"
                aria-label="Refresh product availability"
                disabled={refreshing}
                onClick={() => {
                  void refreshProductsManually();
                }}
              >
                <svg className="icon" aria-hidden="true">
                  <use href="#icon-refresh" />
                </svg>
                <span>Refresh availability</span>
              </button>
            </div>
            <p className="sr-only" id="collection-status" role="status" aria-live="polite">
              {collectionStatus}
            </p>
            <div className="product-grid" id="product-grid" aria-busy={productsLoading}>
              {productsLoading ? (
                <SkeletonCards />
              ) : productsError ? null : products.length === 0 ? (
                <CollectionEmpty
                  onRefresh={() => {
                    void refreshProductsManually();
                  }}
                />
              ) : (
                products.map((product, index) => (
                  <ProductCard
                    key={product.id}
                    product={product}
                    index={index}
                    checkingOut={checkingOut}
                    onAdd={addToCart}
                  />
                ))
              )}
            </div>
            <div className="grid-error" id="grid-error" role="alert" hidden={!productsError}>
              <div className="grid-error-art" aria-hidden="true">
                <svg viewBox="0 0 64 64" focusable="false">
                  <use href="#glyph-star" />
                </svg>
              </div>
              <h3>We couldn’t load the collection.</h3>
              <p id="grid-error-message">{productsError || 'The storefront couldn’t reach the catalog service.'}</p>
              <button
                type="button"
                className="btn btn-ink btn-small"
                data-action="retry-products"
                onClick={() => {
                  void refreshProductsManually();
                }}
              >
                Try again
              </button>
            </div>
          </section>

          <aside
            className="cart-panel"
            id="cart-panel"
            aria-label="Shopping cart"
            ref={cartPanelRef}
            inert={isMobile && !cartOpen}
          >
            <header className="cart-head">
              <div>
                <p className="eyebrow eyebrow-dark">Your cart</p>
                <h2 id="cart-heading" tabIndex={-1} ref={cartHeadingRef}>
                  Order summary
                </h2>
              </div>
              <button
                type="button"
                className="cart-close"
                id="cart-close"
                aria-label="Close cart"
                ref={cartCloseRef}
                onClick={() => closeCart()}
              >
                <svg className="icon" aria-hidden="true">
                  <use href="#icon-close" />
                </svg>
              </button>
            </header>
            <div className="cart-scroll">
              <div id="cart-items" ref={cartItemsRef}>
                {loadingCart ? (
                  <div className="cart-loading" role="status">
                    <span className="mini-spinner" aria-hidden="true"></span>
                    <p>Updating your cart…</p>
                  </div>
                ) : empty ? (
                  <div className="cart-empty">
                    <div className="cart-empty-art" aria-hidden="true">
                      <svg viewBox="0 0 64 64" focusable="false">
                        <use href="#glyph-star" />
                      </svg>
                    </div>
                    <p className="cart-empty-title">Your cart is quiet.</p>
                    <p className="cart-empty-copy">
                      Add a few good things from the collection and they&rsquo;ll wait for you here.
                    </p>
                    <button type="button" className="btn btn-outline btn-small" onClick={browseCollection}>
                      Browse the collection
                    </button>
                  </div>
                ) : (
                  <ul className="cart-items" role="list">
                    {lines.map(({ item, product }) => {
                      const quantity = item.quantity;
                      const incDisabled = checkingOut || quantity >= MAX_ITEM_QUANTITY;
                      const decDisabled = checkingOut || quantity <= 1;
                      const removeDisabled = checkingOut;
                      const incLabel =
                        quantity >= MAX_ITEM_QUANTITY
                          ? 'Increase quantity of ' + product.name + ' (limit ' + MAX_ITEM_QUANTITY + ' per item)'
                          : 'Increase quantity of ' + product.name;
                      const decLabel =
                        quantity <= 1
                          ? 'Decrease quantity of ' + product.name + ' (use remove to delete)'
                          : 'Decrease quantity of ' + product.name;
                      return (
                        <li key={product.id} className="cart-item" data-product-id={product.id}>
                          <div className={'cart-thumb ' + artClassForProduct(products, product.id)} aria-hidden="true">
                            <svg viewBox="0 0 64 64" focusable="false">
                              <use href={'#' + glyphFor(product)} />
                            </svg>
                          </div>
                          <div className="cart-item-main">
                            <div className="cart-item-row">
                              <p className="cart-item-name">{product.name}</p>
                              <button
                                type="button"
                                className="cart-remove"
                                data-action="remove"
                                data-product-id={product.id}
                                aria-label={'Remove ' + product.name + ' from cart'}
                                disabled={removeDisabled}
                                onClick={() => removeCartItem(product.id)}
                              >
                                <svg className="icon" aria-hidden="true">
                                  <use href="#icon-close" />
                                </svg>
                              </button>
                            </div>
                            <p className="cart-item-unit">{cartItemUnitText(product, quantity)}</p>
                            <div className="stepper" role="group" aria-label={'Quantity for ' + product.name}>
                              <button
                                type="button"
                                className="stepper-btn"
                                data-action="decrement"
                                data-product-id={product.id}
                                aria-label={decLabel}
                                disabled={decDisabled}
                                onClick={() => decrementCartItem(product.id)}
                              >
                                <svg className="icon" aria-hidden="true">
                                  <use href="#icon-minus" />
                                </svg>
                              </button>
                              <span className="stepper-qty" aria-live="polite">
                                {quantity}
                              </span>
                              <button
                                type="button"
                                className="stepper-btn"
                                data-action="increment"
                                data-product-id={product.id}
                                aria-label={incLabel}
                                disabled={incDisabled}
                                onClick={() => incrementCartItem(product.id)}
                              >
                                <svg className="icon" aria-hidden="true">
                                  <use href="#icon-plus" />
                                </svg>
                              </button>
                            </div>
                          </div>
                          <div className="cart-line-total">
                            {formatMoney(product.priceCents * quantity, product.currency)}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
              <p className="cart-note" id="cart-note" hidden={!cartNotice}>
                {cartNotice}
              </p>
            </div>
            <form className="cart-foot" id="checkout-form" noValidate onSubmit={handleSubmit}>
              <div className="cart-total-row">
                <span>Total</span>
                <strong id="cart-total">{cartTotalText}</strong>
              </div>
              <p className="cart-total-note">Prices in USD. No hidden fees, no surprise shipping.</p>
              <div className="field">
                <label htmlFor="customer-email">
                  Email address <span>optional</span>
                </label>
                <input
                  id="customer-email"
                  name="customerEmail"
                  type="email"
                  inputMode="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  aria-describedby="email-hint"
                  className={emailInvalid ? 'is-invalid' : undefined}
                  ref={emailInputRef}
                  value={email}
                  onChange={(event) => handleEmailChange(event.target.value)}
                />
                <p className="field-hint" id="email-hint">
                  Used for your order record and receipt. Leave blank to check out as a guest.
                </p>
              </div>
              <div className="cart-error" id="checkout-error" role="alert" tabIndex={-1} hidden={!showCartError} ref={cartErrorRef}>
                {checkoutError}
              </div>
              <button
                type="submit"
                className={'btn btn-checkout' + (checkoutBusy ? ' is-loading' : '')}
                id="checkout-button"
                disabled={checkoutDisabled}
                aria-busy={checkoutBusy}
              >
                <span className="btn-spinner" aria-hidden="true"></span>
                <span id="checkout-label">{checkoutLabel}</span>
              </button>
              <p className="cart-secure">
                <svg className="icon" aria-hidden="true">
                  <use href="#icon-lock" />
                </svg>{' '}
                Stock is reserved before payment, then confirmed once payment succeeds. No double charges.
              </p>
            </form>
          </aside>
        </div>
        <HowItWorks />
      </main>
      <StorefrontFooter />

      <div className="cart-overlay" id="cart-overlay" aria-hidden="true" onClick={() => closeCart()}></div>

      <dialog
        className="receipt-dialog"
        id="receipt-dialog"
        aria-labelledby="receipt-title"
        ref={receiptDialogRef}
        onClose={handleReceiptClosed}
        onCancel={() => {
          receiptFocusTargetRef.current = 'cart';
        }}
        onClick={(event) => {
          if (event.target === receiptDialogRef.current) {
            receiptFocusTargetRef.current = 'cart';
            closeReceipt();
          }
        }}
      >
        {receipt ? (
          <div className="receipt-card">
            <button
              type="button"
              className="receipt-close"
              id="receipt-close"
              aria-label="Close receipt"
              onClick={() => {
                receiptFocusTargetRef.current = 'cart';
                closeReceipt();
              }}
            >
              <svg className="icon" aria-hidden="true">
                <use href="#icon-close" />
              </svg>
            </button>
            <div className="receipt-head">
              <span className="receipt-check" aria-hidden="true">
                <svg viewBox="0 0 24 24" focusable="false">
                  <use href="#icon-check" />
                </svg>
              </span>
              <p className="eyebrow eyebrow-dark">Order confirmed</p>
              <h2 id="receipt-title">You&rsquo;re all set.</h2>
              <p className="receipt-sub" id="receipt-sub">
                Stock is confirmed and payment is captured. Keep this receipt for your records.
              </p>
            </div>
            <div className="receipt-ticket">
              <div className="receipt-meta">
                <div>
                  <span>Order number</span>
                  <span className="receipt-id-wrap">
                    <code id="receipt-id">{receipt.id}</code>
                    <button
                      type="button"
                      className="copy-btn"
                      id="receipt-copy"
                      aria-label="Copy order number"
                      onClick={() => {
                        void copyOrderNumber();
                      }}
                    >
                      <svg className="icon" aria-hidden="true">
                        <use href="#icon-copy" />
                      </svg>
                    </button>
                  </span>
                </div>
                <div>
                  <span>Status</span>
                  <span className="paid-pill" id="receipt-status">
                    {receipt.status === 'paid' ? 'Paid' : receipt.status}
                  </span>
                </div>
                <div>
                  <span>Payment reference</span>
                  <code id="receipt-payment-ref">{receipt.paymentReference || 'Not available'}</code>
                </div>
                <div>
                  <span>Customer email</span>
                  <span id="receipt-email" className="receipt-value">
                    {receipt.customerEmail}
                  </span>
                </div>
                <div>
                  <span>Placed</span>
                  <span id="receipt-date" className="receipt-value">
                    {formatDateTime(receipt.createdAt)}
                  </span>
                </div>
              </div>
              <div className="receipt-divider" aria-hidden="true"></div>
              <ul className="receipt-items" id="receipt-items" role="list">
                {receipt.items.map((item, index) => (
                  <li key={index}>
                    <div>
                      <span className="receipt-item-name">{item.name}</span>
                      <span className="receipt-item-meta">
                        {item.quantity} × {formatMoney(item.unitPriceCents, receipt.currency)}
                      </span>
                    </div>
                    <span className="receipt-item-total">
                      {formatMoney(item.unitPriceCents * item.quantity, receipt.currency)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="receipt-divider" aria-hidden="true"></div>
              <div className="receipt-total">
                <span>Total paid</span>
                <strong id="receipt-total">{formatMoney(receipt.totalCents, receipt.currency)}</strong>
              </div>
              <div className="receipt-barcode" aria-hidden="true"></div>
            </div>
            <p className="receipt-note">
              This receipt is also stored with the gateway so your order can be looked up again. No marketing email is
              sent.
            </p>
            <button type="button" className="btn btn-ink btn-receipt" id="receipt-continue" onClick={continueShopping}>
              Continue shopping
            </button>
          </div>
        ) : null}
      </dialog>

      <div className={toastVisible ? 'toast is-visible' : 'toast'} id="toast" role="status" aria-live="polite" aria-atomic="true">
        {toastMessage}
      </div>
    </>
  );
}

function SkeletonCards() {
  return (
    <>
      {Array.from({ length: 6 }, (_, index) => (
        <article key={index} className="product-card skeleton" aria-hidden="true">
          <div className="skeleton-art"></div>
          <div className="product-body">
            <div className="skeleton-line w-60"></div>
            <div className="skeleton-line w-90"></div>
            <div className="skeleton-line w-75"></div>
            <div className="product-foot">
              <div className="skeleton-line w-30 tall"></div>
              <div className="skeleton-pill"></div>
            </div>
          </div>
        </article>
      ))}
    </>
  );
}

function CollectionEmpty({ onRefresh }: { onRefresh: () => void }) {
  return (
    <div className="collection-empty">
      <div className="collection-empty-art" aria-hidden="true">
        <svg viewBox="0 0 64 64" focusable="false">
          <use href="#glyph-star" />
        </svg>
      </div>
      <h3>The shelves are being restocked.</h3>
      <p>No products are available right now. Try refreshing in a moment.</p>
      <button type="button" className="btn btn-outline btn-small" data-action="retry-products" onClick={onRefresh}>
        Refresh
      </button>
    </div>
  );
}

interface ProductCardProps {
  product: Product;
  index: number;
  checkingOut: boolean;
  onAdd: (productId: string) => void;
}

function ProductCard({ product, index, checkingOut, onAdd }: ProductCardProps) {
  const stock = stockState(product);
  const add = addButtonLabel(product, stock);
  const glyph = glyphFor(product);
  const art = artClassForIndex(index);
  const style = { '--i': index } as CSSProperties;
  return (
    <article className="product-card" data-product-id={product.id} style={style}>
      <div className={'product-art ' + art}>
        <span className={'stock-badge ' + stock.kind}>{stock.label}</span>
        <svg className="art-glyph" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
          <use href={'#' + glyph} />
        </svg>
        <span className="art-index" aria-hidden="true">
          {String(index + 1).padStart(2, '0')}
        </span>
      </div>
      <div className="product-body">
        <h3 className="product-name">{product.name}</h3>
        <p className="product-desc">{product.description}</p>
        <div className="product-foot">
          <span className="product-price">{formatMoney(product.priceCents, product.currency)}</span>
          <button
            type="button"
            className="add-btn"
            data-action="add"
            data-product-id={product.id}
            aria-label={add.aria}
            disabled={add.disabled || checkingOut}
            onClick={() => onAdd(product.id)}
          >
            <svg className="icon" aria-hidden="true">
              <use href="#icon-plus" />
            </svg>
            <span className="add-label">{add.text}</span>
          </button>
        </div>
      </div>
    </article>
  );
}

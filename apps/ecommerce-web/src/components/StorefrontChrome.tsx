import type { RefObject } from 'react';
import OpsLink from './OpsLink';

export interface TopbarProps {
  cartCount: number;
  cartOpen: boolean;
  onCartToggle: () => void;
  cartToggleRef: RefObject<HTMLButtonElement | null>;
}

export function Topbar({ cartCount, cartOpen, onCartToggle, cartToggleRef }: TopbarProps) {
  const cartLabel = cartCount === 0 ? 'Open cart, empty' : 'Open cart, ' + cartCount + ' item' + (cartCount === 1 ? '' : 's');
  return (
    <header className="topbar">
      <div className="topbar-inner">
        <a className="brand" href="#top" aria-label="Northstar Supply home">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 64 64" focusable="false">
              <use href="#glyph-brand" />
            </svg>
          </span>
          <span className="brand-name">
            Northstar <em>Supply</em>
          </span>
        </a>
        <nav className="topnav" aria-label="Primary">
          <a className="topnav-link" href="#collection">
            Collection
          </a>
          <a className="topnav-link" href="#how">
            How it runs
          </a>
          <OpsLink className="topnav-link">Ops</OpsLink>
          <button
            type="button"
            className="cart-toggle"
            id="cart-toggle"
            ref={cartToggleRef}
            aria-controls="cart-panel"
            aria-expanded={cartOpen}
            aria-label={cartLabel}
            onClick={onCartToggle}
          >
            <svg className="icon" aria-hidden="true">
              <use href="#icon-bag" />
            </svg>
            <span className="cart-toggle-label">Cart</span>
            <span className="cart-count" id="cart-count" hidden={cartCount === 0}>
              {cartCount}
            </span>
          </button>
        </nav>
      </div>
    </header>
  );
}

export function Hero() {
  return (
    <section className="hero" aria-labelledby="hero-title">
      <div className="wrap hero-inner">
        <div className="hero-copy">
          <p className="eyebrow eyebrow--light">
            <span className="pulse-dot" aria-hidden="true"></span> Open for orders · live storefront
          </p>
          <h1 id="hero-title">
            Good tools for
            <br />
            <em>focused days.</em>
          </h1>
          <p className="hero-lede">
            Considered essentials for desk, studio, and slow mornings. Every order is priced, reserved, and paid for by
            live microservices running on our own cluster.
          </p>
          <div className="hero-actions">
            <a className="btn btn-primary" href="#collection">
              Shop the collection{' '}
              <svg className="icon" aria-hidden="true">
                <use href="#icon-arrow" />
              </svg>
            </a>
            <a className="btn btn-ghost" href="#how">
              How it runs
            </a>
          </div>
          <ul className="hero-facts" role="list">
            <li>
              <svg className="icon" aria-hidden="true">
                <use href="#icon-check" />
              </svg>{' '}
              Stock reserved before payment
            </li>
            <li>
              <svg className="icon" aria-hidden="true">
                <use href="#icon-check" />
              </svg>{' '}
              Idempotent checkout
            </li>
            <li>
              <svg className="icon" aria-hidden="true">
                <use href="#icon-check" />
              </svg>{' '}
              Self-hosted on Kubernetes
            </li>
          </ul>
        </div>
        <div className="hero-art" aria-hidden="true">
          <svg className="compass" viewBox="0 0 480 480" focusable="false">
            <circle cx="240" cy="240" r="218" className="compass-ring" />
            <circle cx="240" cy="240" r="170" className="compass-ring compass-ring--dashed" />
            <g className="compass-orbit">
              <circle cx="240" cy="240" r="170" fill="none" stroke="rgba(247,242,232,.14)" strokeWidth="1" strokeDasharray="2 10" />
              <circle cx="240" cy="70" r="5" fill="#e9a23b" />
              <circle cx="110" cy="328" r="3" fill="#f7f2e8" opacity=".7" />
            </g>
            <path d="M240 240 L240 132 L348 240 L240 348 L132 240 Z" className="compass-diamond" />
            <g className="compass-mini" transform="rotate(45 240 240)">
              <path d="M240 118l15 107 107 15-107 15-15 107-15-107-107-15 107-15z" />
            </g>
            <g className="compass-star">
              <path className="facet facet--cream" d="M240 54L198 198L240 240Z" />
              <path className="facet facet--amber" d="M240 54L282 198L240 240Z" />
              <path className="facet facet--cream" d="M426 240L282 198L240 240Z" />
              <path className="facet facet--amber" d="M426 240L282 282L240 240Z" />
              <path className="facet facet--cream" d="M240 426L282 282L240 240Z" />
              <path className="facet facet--amber" d="M240 426L198 282L240 240Z" />
              <path className="facet facet--cream" d="M54 240L198 282L240 240Z" />
              <path className="facet facet--amber" d="M54 240L198 198L240 240Z" />
              <circle cx="240" cy="240" r="13" fill="#fbf7ef" />
              <circle cx="240" cy="240" r="7" fill="#e9a23b" />
            </g>
            <g className="compass-sparkles">
              <circle cx="62" cy="96" r="2.4" fill="#f7f2e8" opacity=".65" />
              <circle cx="410" cy="78" r="3" fill="#e9a23b" opacity=".9" />
              <circle cx="430" cy="392" r="2.4" fill="#f7f2e8" opacity=".55" />
              <circle cx="72" cy="420" r="2" fill="#e9a23b" opacity=".7" />
              <circle cx="390" cy="440" r="1.8" fill="#f7f2e8" opacity=".4" />
              <circle cx="22" cy="280" r="1.8" fill="#f7f2e8" opacity=".4" />
            </g>
          </svg>
        </div>
      </div>
    </section>
  );
}

export function HowItWorks() {
  return (
    <section className="how" id="how" aria-labelledby="how-title">
      <div className="how-inner">
        <div className="how-head">
          <div>
            <p className="eyebrow eyebrow-dark">Under the hood</p>
            <h2 id="how-title">A storefront with real plumbing.</h2>
          </div>
          <p className="how-copy">
            This page is served by a NestJS gateway. Catalog, stock, and payments live in separate services that talk
            gRPC over the cluster, and every order lands in Postgres. Prometheus scrapes the gateway&rsquo;s metrics
            while Grafana draws the picture.
          </p>
        </div>
        <ol className="pipeline" role="list">
          <li className="pipeline-step">
            <span className="pipeline-num">01</span>
            <h3>Reserve</h3>
            <p>Inventory locks stock for your order before any payment is attempted.</p>
          </li>
          <li className="pipeline-step">
            <span className="pipeline-num">02</span>
            <h3>Pay</h3>
            <p>Payments authorizes the server-computed total with an idempotency key.</p>
          </li>
          <li className="pipeline-step">
            <span className="pipeline-num">03</span>
            <h3>Confirm</h3>
            <p>Stock is committed only once payment succeeds. Declines release the hold.</p>
          </li>
          <li className="pipeline-step">
            <span className="pipeline-num">04</span>
            <h3>Record</h3>
            <p>The order, line items, and payment reference are stored for your receipt.</p>
          </li>
        </ol>
        <div className="stack-row" aria-label="Technology stack">
          <span className="stack-chip">NestJS gateway</span>
          <span className="stack-chip">gRPC inventory</span>
          <span className="stack-chip">gRPC payments</span>
          <span className="stack-chip">PostgreSQL</span>
          <span className="stack-chip">Kubernetes + HPA</span>
          <span className="stack-chip">Prometheus + Grafana</span>
        </div>
      </div>
    </section>
  );
}

export function StorefrontFooter() {
  const year = new Date().getFullYear();
  return (
    <footer className="footer">
      <div className="footer-inner">
        <div className="footer-brand">
          <a className="brand" href="#top" aria-label="Northstar Supply home">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 64 64" focusable="false">
                <use href="#glyph-brand" />
              </svg>
            </span>
            <span className="brand-name">
              Northstar <em>Supply</em>
            </span>
          </a>
          <p>
            Considered goods for focused work, served by a small fleet of self-hosted microservices. Built as a showcase
            of NestJS, gRPC, and Kubernetes.
          </p>
        </div>
        <div className="footer-meta">
          <p className="footer-label">Showcase stack</p>
          <p>NestJS · gRPC · PostgreSQL · Kubernetes · Prometheus · Grafana</p>
          <p className="footer-links">
            <OpsLink className="footer-link">Operations dashboard</OpsLink>
          </p>
          <p className="footer-small">
            &copy; {year} Northstar Supply. Demo storefront, no real charges.
          </p>
        </div>
      </div>
    </footer>
  );
}

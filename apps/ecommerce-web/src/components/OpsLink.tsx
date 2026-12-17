import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { readOpsLink } from '../config';

interface OpsLinkProps {
  className?: string;
  children?: ReactNode;
}

// Storefront link to the ops dashboard: external on GitHub Pages (apiBaseUrl set),
// internal React Router navigation when the gateway serves the same app at /ops/.
export default function OpsLink({ className, children = 'Ops' }: OpsLinkProps) {
  const target = readOpsLink();
  if (target.external) {
    return (
      <a className={className} href={target.href}>
        {children}
      </a>
    );
  }
  return (
    <Link className={className} to={target.href}>
      {children}
    </Link>
  );
}

/* ------------------------------------------------------------------ */
/* SEO engine — zero-dependency per-page meta manager.                 */
/*                                                                     */
/*  - SeoManager: central route-aware meta (title, description,        */
/*    canonical, robots, Open Graph, Twitter Card) — mount once in App */
/*  - usePageMeta:  for dynamic pages (e.g. ProjectDetails) to set     */
/*    data-driven meta + Product JSON-LD once content has loaded       */
/* ------------------------------------------------------------------ */
import { useEffect } from 'react';
import { useLocation, matchPath } from 'react-router-dom';

export const SITE_URL = 'https://www.inovitaz.in';
export const DEFAULT_OG_IMAGE = `${SITE_URL}/og-image.jpg`;

const DEFAULT_TITLE = 'InovitaZ — Custom Project Builds & DIY Docs Bundles';
const DEFAULT_DESC =
  'InovitaZ designs, assembles and delivers working engineering projects — IoT, robotics, embedded systems — at VIT-AP University. Buy a custom build or grab an instant DIY docs bundle with code, circuits and reports.';

/* -------- low-level DOM helpers -------- */
const upsertMeta = (attr, key, content) => {
  if (!content) return;
  let el = document.head.querySelector(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement('meta');
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
};

const setCanonical = (href) => {
  let link = document.head.querySelector('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.setAttribute('rel', 'canonical');
    document.head.appendChild(link);
  }
  link.setAttribute('href', href);
};

const PAGE_JSONLD_ID = 'page-jsonld';
const setPageJsonLd = (data) => {
  document.getElementById(PAGE_JSONLD_ID)?.remove();
  if (!data) return;
  const script = document.createElement('script');
  script.type = 'application/ld+json';
  script.id = PAGE_JSONLD_ID;
  script.text = JSON.stringify(data);
  document.head.appendChild(script);
};

/* -------- the one function that applies a full meta set -------- */
export function applyPageMeta({
  title,
  description,
  robots = 'index, follow',
  canonical,
  ogType = 'website',
  ogImage = DEFAULT_OG_IMAGE,
  jsonLd = null,
}) {
  const finalTitle = title || DEFAULT_TITLE;
  const desc = description || DEFAULT_DESC;
  const canonicalUrl = canonical || `${SITE_URL}${window.location.pathname}`;

  document.title = finalTitle;
  upsertMeta('name', 'description', desc);
  upsertMeta('name', 'robots', robots);
  setCanonical(canonicalUrl);

  upsertMeta('property', 'og:type', ogType);
  upsertMeta('property', 'og:title', finalTitle);
  upsertMeta('property', 'og:description', desc);
  upsertMeta('property', 'og:url', canonicalUrl);
  upsertMeta('property', 'og:image', ogImage);

  upsertMeta('name', 'twitter:card', 'summary_large_image');
  upsertMeta('name', 'twitter:title', finalTitle);
  upsertMeta('name', 'twitter:description', desc);
  upsertMeta('name', 'twitter:image', ogImage);

  setPageJsonLd(jsonLd);
}

/* -------- per-route meta table (first match wins) -------- */
const I = 'index, follow';
const N = 'noindex, follow';

const ROUTE_META = [
  {
    pattern: '/',
    meta: { title: DEFAULT_TITLE, description: DEFAULT_DESC, robots: I },
  },
  {
    pattern: '/projects',
    meta: {
      title: 'Projects — IoT, Robotics & Embedded Systems | InovitaZ',
      description:
        'Browse verified engineering projects with complete documentation: circuit diagrams, source code, project reports and build notes. Order a custom build or download a DIY bundle instantly.',
      robots: I,
    },
  },
  {
    pattern: '/support',
    meta: {
      title: 'Support & Contact | InovitaZ',
      description:
        'Questions about a custom build or a docs bundle? Message the InovitaZ team — a real human replies within 24 hours. WhatsApp +91 97055 94777.',
      robots: I,
    },
  },
  {
    pattern: '/about',
    meta: {
      title: 'About InovitaZ — Engineering Project Builders',
      description:
        'InovitaZ is a student-focused engineering studio at VIT-AP University: we design, build, test and deliver working hardware projects along with complete documentation bundles.',
      robots: I,
    },
  },
  {
    pattern: '/track',
    meta: {
      title: 'Track My Order | InovitaZ',
      description: 'Follow your InovitaZ build in real time — advance payment, build progress, balance and delivery, all in one place.',
      robots: I,
    },
  },
  {
    pattern: '/privacy',
    meta: { title: 'Privacy Policy | InovitaZ', description: 'How InovitaZ collects, uses and protects your personal data across accounts, orders and payments.', robots: I },
  },
  {
    pattern: '/terms',
    meta: { title: 'Terms of Service | InovitaZ', description: 'The terms that govern purchases of custom project builds and DIY docs bundles from InovitaZ.', robots: I },
  },
  {
    pattern: '/refund',
    meta: { title: 'Refund Policy | InovitaZ', description: 'Refund and cancellation policy for InovitaZ custom build orders and DIY docs bundles.', robots: I },
  },
  {
    pattern: '/cookies',
    meta: { title: 'Cookie Policy | InovitaZ', description: 'How InovitaZ uses cookies and similar technologies, and how you can control them.', robots: I },
  },
  {
    pattern: '/security',
    meta: { title: 'Security | InovitaZ', description: 'How InovitaZ protects your account, payments and data — HTTPS, secure payments via Razorpay, and responsible disclosure.', robots: I },
  },
  /* Dynamic public page — base meta here; ProjectDetails overrides with
     real title/description/Product JSON-LD via usePageMeta. */
  {
    pattern: '/projects/:id',
    meta: { title: 'Project Details | InovitaZ', description: DEFAULT_DESC, robots: I },
  },
  /* Utility + private routes — keep out of the index. */
  { pattern: '/login', meta: { title: 'Log In | InovitaZ', robots: N } },
  { pattern: '/signup', meta: { title: 'Create Your Account | InovitaZ', robots: N } },
  { pattern: '/verify-email', meta: { title: 'Verify Your Email | InovitaZ', robots: N } },
  { pattern: '/forgot-password', meta: { title: 'Forgot Password | InovitaZ', robots: N } },
  { pattern: '/reset-password/:token', meta: { title: 'Reset Password | InovitaZ', robots: N } },
  { pattern: '/cart', meta: { title: 'Your Cart | InovitaZ', robots: N } },
  { pattern: '/order/:projectId', meta: { title: 'Place Your Build Order | InovitaZ', robots: N } },
  { pattern: '/dashboard', meta: { title: 'My Dashboard | InovitaZ', robots: N } },
  { pattern: '/admin/*', meta: { title: 'Admin | InovitaZ', robots: 'noindex, nofollow' } },
];

const NOT_FOUND_META = { title: 'Page Not Found | InovitaZ', description: 'The page you are looking for does not exist.', robots: 'noindex, follow' };

/* -------- central route-aware manager — mount once inside the Router -------- */
export function SeoManager() {
  const location = useLocation();

  useEffect(() => {
    const path = location.pathname;
    const matched = ROUTE_META.find((r) => matchPath({ path: r.pattern, end: true }, path));
    const meta = matched ? matched.meta : NOT_FOUND_META;
    applyPageMeta({ ...meta, canonical: `${SITE_URL}${path}` });
  }, [location.pathname]);

  return null;
}

/* -------- hook for dynamic pages (data-driven meta) -------- */
export function usePageMeta(meta) {
  const serialized = JSON.stringify(meta);
  useEffect(() => {
    if (meta) applyPageMeta(meta);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serialized]);
}

/* -------- Product JSON-LD builder (project pages) -------- */
export const absoluteUrl = (src) => {
  if (!src) return DEFAULT_OG_IMAGE;
  return src.startsWith('http') ? src : `${SITE_URL}${src.startsWith('/') ? '' : '/'}${src}`;
};

export const productJsonLd = ({ title, description, image, priceRupees, url }) => ({
  '@context': 'https://schema.org',
  '@type': 'Product',
  name: title,
  image: [absoluteUrl(image)],
  description,
  brand: { '@type': 'Brand', name: 'InovitaZ' },
  offers: {
    '@type': 'Offer',
    url,
    priceCurrency: 'INR',
    price: String(priceRupees),
    availability: 'https://schema.org/InStock',
    itemCondition: 'https://schema.org/NewCondition',
  },
});

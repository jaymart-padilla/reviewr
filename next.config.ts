import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // Vercel Functions cap the entire request payload at 4.5 MB. | refer: https://vercel.com/docs/functions/limitations
      bodySizeLimit: '4.5mb',
    },
  },
  // The upload check's worker thread imports these unbundled (plain .mjs, started by path): kept external so the
  // server trace ships them. | refer: app/(protected)/workspaces/lib/markdown/validate-in-worker.ts
  serverExternalPackages: [
    'micromark',
    'micromark-extension-gfm',
    'mdast-util-from-markdown',
    'mdast-util-gfm',
  ],
  outputFileTracingIncludes: {
    // Route hosting the upload Server Action: its validation worker and the shared modules it loads by path.
    '/workspaces/*': ['./app/(protected)/workspaces/lib/markdown/*.mjs'],
  },
  turbopack: {
    resolveAlias: {
      // The 'browser' build reads `document`, which the conversion Web Worker (refer: https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API) does not have: use the DOM-free build.
      'decode-named-character-reference':
        './node_modules/decode-named-character-reference/index.js',
    },
  },
};

export default nextConfig;

import type { NextConfig } from 'next';

const staticExport = process.env.CIBO_STATIC_EXPORT === 'true';

const preview = process.env.NEXT_PUBLIC_CIBO_DESIGN_PREVIEW === 'true';
const config: NextConfig = {
  typescript: { tsconfigPath: preview ? 'tsconfig.preview.json' : 'tsconfig.json' },
  turbopack: preview ? { resolveAlias: {
    '@cibo/demo': './design-preview/entry.ts',
    '@cibo/demo-api': './design-preview/api.ts',
  } } : {},
  output: staticExport ? 'export' : 'standalone',
  poweredByHeader: false,
  devIndicators: { position: 'bottom-right' },
  experimental: { proxyClientMaxBodySize: '65mb' },
  rewrites: staticExport
    ? undefined
    : async () => {
        return [
          {
            source: '/.well-known/:path*',
            destination: `http://127.0.0.1:${process.env.CIBO_API_PORT ?? '4000'}/.well-known/:path*`,
          },
          {
            source: '/api/:path*',
            destination: `http://127.0.0.1:${process.env.CIBO_API_PORT ?? '4000'}/api/:path*`,
          },
        ];
      },
};
export default config;

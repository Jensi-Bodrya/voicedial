import type { NextConfig } from 'next';

const api = process.env.API_BASE_URL ?? 'http://localhost:3001';

const nextConfig: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  transpilePackages: ['@voice/contracts'],
  experimental: { optimizePackageImports: ['@voice/contracts'] },
  webpack(config) {
    config.resolve.extensionAlias = {
      ...config.resolve.extensionAlias,
      // Workspace contracts use Node ESM specifiers and ship TypeScript source.
      '.js': ['.js', '.ts'],
    };
    return config;
  },
  async redirects() {
    // The bare domain only serves Clerk's proxy at /__clerk; Clerk requires the proxy on vanidial.com.
    // Everything else goes to www, as the Vercel domain redirect used to do.
    return [
      {
        source: '/:path((?!__clerk(?:/|$)).*)',
        has: [{ type: 'host', value: 'vanidial.com' }],
        destination: 'https://www.vanidial.com/:path',
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return [{ source: '/api/v1/:path*', destination: `${api}/api/v1/:path*` }];
  },
};

export default nextConfig;

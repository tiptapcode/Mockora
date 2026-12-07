import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output: 'standalone',
  poweredByHeader: false,
  reactStrictMode: true,
  compress: true,
  transpilePackages: ['@mockora/shared'],
  // Avoid Next 15 cross-origin /_next/* warnings when opening via 127.0.0.1
  allowedDevOrigins: ['127.0.0.1', 'localhost'],
  // Tree-shake large client libs (Next.js production checklist)
  experimental: {
    optimizePackageImports: ['@monaco-editor/react']
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${process.env.MOCKORA_API_URL ?? 'http://127.0.0.1:4000'}/api/:path*`
      },
      {
        // Gateway path through the Next dev proxy (same-origin as studio)
        source: '/m/:path*',
        destination: `${process.env.MOCKORA_API_URL ?? 'http://127.0.0.1:4000'}/m/:path*`
      }
    ];
  },

  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()'
          }
        ]
      },
      {
        source: '/icon-:size(\\d+).png',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable'
          }
        ]
      },
      {
        source: '/favicon.:ext(ico|svg)',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=86400'
          }
        ]
      }
    ];
  }
};

export default nextConfig;

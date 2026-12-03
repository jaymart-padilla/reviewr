import { siteConfig } from '@/lib/config';
import type { MetadataRoute } from 'next';

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    {
      url: new URL('/', siteConfig.url).href,
      priority: 1.0,
    },
  ];
}

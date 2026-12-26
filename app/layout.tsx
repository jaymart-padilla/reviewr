import { TooltipProvider } from '@/components/ui/tooltip';
import { Toaster } from '@/components/theme/Toaster';
import { NavigationProgress } from '@/components/navigation-progress';
import { Geist, Geist_Mono, Inter } from 'next/font/google';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { BORING_MODE_SCRIPT } from '@/components/theme/boring-mode';
import { siteConfig } from '@/lib/config';
import { cn } from '@/lib/utils';
import './globals.css';
import type { Metadata } from 'next';

const inter = Inter({ subsets: ['latin'], variable: '--font-sans' });

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
});

export const metadata: Metadata = {
  metadataBase: new URL(siteConfig.url),
  title: {
    default: siteConfig.name,
    template: `%s | ${siteConfig.name}`,
  },
  description: siteConfig.description,
  verification: {
    google: 'kM18emBJP5RpzSXWi2BI57osuexW5l6S9vAhigMZlyw',
  },
  openGraph: {
    type: 'website',
    url: siteConfig.url,
    siteName: siteConfig.name,
  },
  twitter: {
    card: 'summary_large_image',
  },
  robots: {
    index: true,
    follow: true,
  },
};

/** WebSite structured data: Google takes the site name shown in search results from this. */
const websiteJsonLd = {
  '@context': 'https://schema.org', // vocabulary the labels below come from (the dictionary Google, Bing and others share)
  '@type': 'WebSite', // what is described: the whole website, not a product or an article
  name: siteConfig.name,
  alternateName: new URL(siteConfig.url).host, // backup name if Google isn't confident in the first
  url: new URL('/', siteConfig.url).href, // home address
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      data-boring="off"
      className={cn(
        'h-full',
        'antialiased',
        geistSans.variable,
        geistMono.variable,
        'font-sans',
        inter.variable
      )}
      suppressHydrationWarning
    >
      <body className="flex min-h-full flex-col motion-reduce:transition-none dark:bg-black">
        <script dangerouslySetInnerHTML={{ __html: BORING_MODE_SCRIPT }} />
        <script
          type="application/ld+json"
          // '<' escaped so the JSON can never close the script tag (Next.js JSON-LD guide)
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(websiteJsonLd).replace(/</g, '\\u003c'),
          }}
        />
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          // disableTransitionOnChange
        >
          <TooltipProvider delay={150}>{children}</TooltipProvider>
          <Toaster />
          <NavigationProgress />
        </ThemeProvider>
      </body>
    </html>
  );
}

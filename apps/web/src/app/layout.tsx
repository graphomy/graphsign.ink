import type { Metadata } from 'next';
import { Geist, Geist_Mono, Roboto } from 'next/font/google';
import { BrandingProvider } from '@/components/features/branding/BrandingProvider';
import './globals.css';

const geistSans = Geist({
  variable: '--font-geist-sans',
  subsets: ['latin'],
});

const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
});

const roboto = Roboto({
  variable: '--font-roboto',
  weight: ['400', '500', '700'],
  subsets: ['latin'],
});

import { DomainCanonicalizer } from '@/components/DomainCanonicalizer';

export const metadata: Metadata = {
  title: 'graphsign.ink — Electronic Signature Platform',
  description:
    'Open-source, globally compliant document generation, agreement workflow, and electronic signature platform.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} ${roboto.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-neutral-50 text-neutral-900">
        <DomainCanonicalizer />
        <BrandingProvider>{children}</BrandingProvider>
      </body>
    </html>
  );
}

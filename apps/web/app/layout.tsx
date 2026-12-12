import type { Metadata } from 'next';
import { ClerkProvider } from '@clerk/nextjs';
import { Manrope } from 'next/font/google';
import './globals.css';

const manrope = Manrope({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  display: 'swap',
  variable: '--font-manrope',
});

export const metadata: Metadata = {
  title: 'VoiceDial | AI Voice Agents for Outbound Campaigns',
  description: 'AI voice agents for cold calling, marketing outreach, and discovery campaigns across the US, Canada, and India.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" className={manrope.variable} suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{const saved=localStorage.getItem('voicedial-theme');const theme=saved==='light'||saved==='dark'?saved:(matchMedia('(prefers-color-scheme: light)').matches?'light':'dark');document.documentElement.dataset.theme=theme;document.documentElement.style.colorScheme=theme}catch{}",
          }}
        />
      </head>
      <body>
        {process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ? (
          <ClerkProvider
            localization={{
              signIn: { start: { title: 'Sign in to VoiceDial' } },
              signUp: { start: { title: 'Create your VoiceDial account' } },
            }}
            signInUrl="/login"
            signUpUrl="/sign-up"
            signInForceRedirectUrl="/app"
            signUpForceRedirectUrl="/app"
          >
            {children}
          </ClerkProvider>
        ) : (
          children
        )}
      </body>
    </html>
  );
}


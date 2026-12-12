import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import { NextResponse, type NextRequest, type NextFetchEvent } from 'next/server';

const isConsole = createRouteMatcher(['/app(.*)']);
const CLERK_PROXY_PATH = '/__clerk';

const handleClerk = clerkMiddleware(
  async (auth, req) => {
    if (isConsole(req)) await auth.protect();
  },
  {
    signInUrl: '/login',
    // Serve Clerk's Frontend API from our own domain at /__clerk, so the browser talks to one host
    // instead of also connecting to clerk.vanidial.com. Some home networks drop idle IPv6 connections
    // to Clerk's servers, which made the sign-in box and Google sign-in hang for about 10 seconds.
    // The route is always on, so it can be checked before the switch. Browsers only use it once
    // NEXT_PUBLIC_CLERK_PROXY_URL is set; Clerk's dashboard must name the same proxy URL.
    frontendApiProxy: {
      enabled: (url) => url.pathname.startsWith(CLERK_PROXY_PATH),
      path: CLERK_PROXY_PATH,
    },
  },
);

export default function middleware(req: NextRequest, event: NextFetchEvent) {
  if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) return NextResponse.next();
  return handleClerk(req, event);
}

export const config = { matcher: ['/app/:path*', '/login', '/sign-up', '/__clerk/:path*'] };

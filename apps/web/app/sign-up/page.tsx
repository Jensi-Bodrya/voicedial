'use client';

import { SignUp } from '@clerk/nextjs';
import Link from 'next/link';

export default function SignUpPage() {
  return (
    <main className="auth-page">
      <section className="auth-panel">
        <div className="auth-inner">
          <h1>Create your VoiceDial account</h1>
          {process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ? (
            <SignUp routing="hash" signInUrl="/login" forceRedirectUrl="/app" />
          ) : (
            <p>
              Account signup is unavailable. <Link href="/login">Return to login</Link>.
            </p>
          )}
        </div>
      </section>
    </main>
  );
}

import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { AppShell } from "@/components/allma/app-shell";
import { AllmaChat } from "@/components/allma/allma-chat";
import { supabase } from "@/integrations/supabase/client";

export function LandingPage() {
  const navigate = useNavigate();
  const [ready, setReady] = useState(false);

  // The app is for registered members only: anyone who is not signed in is
  // sent to sign up / sign in instead of getting the guest chat.
  useEffect(() => {
    let active = true;
    // Freeze fix: the whole app used to sit on a bare "Loading…" wall until
    // getSession() answered — and when the stored token needs a refresh,
    // that answer waits on the auth server, which on a phone connection can
    // take many seconds and reads as a frozen app. If a session is stored
    // on this device, open the app immediately and verify in the
    // background; a signed-out result still redirects to /auth.
    let hasStoredSession = false;
    try {
      hasStoredSession = Object.keys(window.localStorage).some(
        (key) => key.startsWith("sb-") && key.endsWith("-auth-token"),
      );
    } catch {
      hasStoredSession = false;
    }
    if (hasStoredSession) setReady(true);
    supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      if (!data.session) {
        navigate({ to: "/auth", replace: true });
      } else {
        setReady(true);
      }
    });
    return () => {
      active = false;
    };
  }, [navigate]);

  if (!ready) {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-background">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }

  return (
    <AppShell title="Allma Safety AI">
      <AllmaChat key="landing-guest" threadId={null} fixedComposer />
    </AppShell>
  );
}

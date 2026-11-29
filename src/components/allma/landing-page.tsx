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

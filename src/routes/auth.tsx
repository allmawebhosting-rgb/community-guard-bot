import { useEffect, useState } from "react";
import { createFileRoute, useNavigate, Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { ArrowLeft, ArrowRight, Loader2, Phone } from "lucide-react";
import { z } from "zod";
import { BrandLockup } from "@/components/allma/brand";
import { Mascot } from "@/components/allma/mascot";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { supabase } from "@/integrations/supabase/client";
import { lovable } from "@/integrations/lovable";
import { DISCLAIMER } from "@/lib/allma";
import { resolvePostAuthPath } from "@/lib/onboarding";
import { formatLocalInput, isLikelyValidPhone } from "@/lib/phone";
import { phoneLoginEmail } from "@/lib/phone-auth";
import { signUpWithPhone } from "@/lib/phone-auth.functions";

function PhoneField({
  value,
  onChange,
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <div className="flex h-14 items-center gap-3 rounded-2xl border border-input bg-background/60 px-4 transition-shadow focus-within:ring-2 focus-within:ring-ring">
      <span className="flex shrink-0 items-center gap-1.5 text-[15px] font-semibold">
        <span aria-hidden className="text-lg leading-none">
          🇺🇬
        </span>
        +256
      </span>
      <span className="h-6 w-px shrink-0 bg-border" />
      <input
        type="tel"
        inputMode="numeric"
        autoComplete="tel-national"
        autoFocus={autoFocus}
        placeholder="772 123 456"
        value={formatLocalInput(value)}
        onChange={(e) => onChange(e.target.value)}
        aria-label="Phone number"
        className="h-full w-full bg-transparent text-base outline-none placeholder:text-muted-foreground/50"
      />
    </div>
  );
}

export const Route = createFileRoute("/auth")({
  validateSearch: (search: Record<string, unknown>): { next?: string } =>
    typeof search.next === "string" && search.next.startsWith("/") && !search.next.startsWith("//")
      ? { next: search.next }
      : {},
  head: () => ({
    meta: [
      { title: "Sign in — Allma Safety AI" },
      {
        name: "description",
        content:
          "Sign in to Allma Safety AI to save your reports, emergency history and conversations securely.",
      },
      { property: "og:title", content: "Sign in — Allma Safety AI" },
      {
        property: "og:description",
        content: "Access your Allma Safety AI dashboard, reports and emergency history.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: AuthPage,
});

const credentials = z.object({
  email: z.string().trim().email("Enter a valid email address").max(255),
  password: z.string().min(8, "Password must be at least 8 characters").max(72),
});

function AuthPage() {
  const navigate = useNavigate();
  const { next } = Route.useSearch();
  const goNext = async (userId?: string) => {
    const id = userId ?? (await supabase.auth.getUser()).data.user?.id;
    if (!id) {
      navigate({ to: "/auth", replace: true });
      return;
    }
    const target = await resolvePostAuthPath(id, next);
    if (target === next) window.location.href = target;
    else navigate({ to: target, replace: true });
  };
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [loading, setLoading] = useState(false);
  const [checkEmail, setCheckEmail] = useState(false);
  const [useEmail, setUseEmail] = useState(false);
  const [phone, setPhone] = useState("");
  const [authStep, setAuthStep] = useState<"phone" | "pin">("phone");

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      if (data.session) void goNext(data.session.user.id);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate, next]);

  async function signIn() {
    const parsed = credentials.safeParse({ email, password });
    if (!parsed.success) return toast.error(parsed.error.issues[0].message);
    setLoading(true);
    const { error } = await supabase.auth.signInWithPassword(parsed.data);
    setLoading(false);
    if (error) return toast.error(error.message);
    void goNext();
  }

  async function signUp() {
    const parsed = credentials.safeParse({ email, password });
    if (!parsed.success) return toast.error(parsed.error.issues[0].message);
    setLoading(true);
    const { data, error } = await supabase.auth.signUp({
      ...parsed.data,
      options: {
        emailRedirectTo: next ? `${window.location.origin}${next}` : window.location.origin,
        data: { full_name: fullName.trim().slice(0, 80) || null },
      },
    });
    setLoading(false);
    if (error) return toast.error(error.message);
    if (!data.session) {
      setCheckEmail(true);
      return;
    }
    void goNext(data.session.user.id);
  }

  function toPinStep() {
    if (!isLikelyValidPhone(phone)) return toast.error("Enter a valid phone number.");
    setPassword("");
    setAuthStep("pin");
  }

  // One flow for both new and returning phone users: creating an account when
  // the number is new, and signing in when it already exists.
  async function submitPin() {
    if (!isLikelyValidPhone(phone)) return toast.error("Enter a valid phone number.");
    if (!/^\d{6}$/.test(password)) return toast.error("Enter your 6-digit PIN.");
    setLoading(true);
    try {
      const res = await signUpWithPhone({ data: { phone, password } });
      if (res.ok) {
        const { error } = await supabase.auth.signInWithPassword({
          email: phoneLoginEmail(phone)!,
          password,
        });
        setLoading(false);
        if (error) return toast.error("Account created. Please sign in.");
        void goNext();
        return;
      }
      if (res.code === "account_exists") {
        const { error } = await supabase.auth.signInWithPassword({
          email: phoneLoginEmail(phone)!,
          password,
        });
        setLoading(false);
        if (error) {
          return toast.error("That PIN is not correct for this number. Please try again.");
        }
        void goNext();
        return;
      }
      setLoading(false);
      return toast.error(res.error);
    } catch (e) {
      setLoading(false);
      toast.error(e instanceof Error ? e.message : "Something went wrong. Please try again.");
    }
  }

  async function google() {
    const redirectTo = new URL("/auth", window.location.origin);
    if (next) redirectTo.searchParams.set("next", next);

    setLoading(true);
    // The self-hosted custom domain runs on its own backend, where the
    // managed sign-in broker is not available; use that backend's Google setup.
    if (/(^|\.)allmasafetyai\.online$/.test(window.location.hostname)) {
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: redirectTo.toString() },
      });
      setLoading(false);
      if (error) toast.error(`Google sign-in failed: ${error.message}`);
      return;
    }
    try {
      const result = await lovable.auth.signInWithOAuth("google", {
        redirect_uri: redirectTo.toString(),
      });
      if (result.error) {
        toast.error(`Google sign-in failed: ${result.error.message}`);
        return;
      }
      if (result.redirected) return;
      void goNext();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Google sign-in could not start.");
    } finally {
      setLoading(false);
    }
  }

  const showAltAuth = !checkEmail && (useEmail || authStep === "phone");

  return (
    <div className="relative min-h-[100dvh] overflow-hidden bg-background">
      <div className="aurora-bg pointer-events-none fixed inset-0 -z-10" />

      {/* ── Desktop split layout ─────────────────────────────────────── */}
      <div className="flex min-h-[100dvh] lg:flex-row">
        {/* Left hero panel — desktop only */}
        <div className="relative hidden flex-col items-center justify-center overflow-hidden px-12 py-16 lg:flex lg:w-[52%] xl:w-[55%]">
          <div className="pointer-events-none absolute inset-0 hero-glow opacity-70" />
          <div className="pointer-events-none absolute -top-24 -right-24 h-96 w-96 rounded-full bg-primary/10 blur-3xl" />
          <div className="pointer-events-none absolute -bottom-24 -left-24 h-80 w-80 rounded-full bg-primary-glow/10 blur-3xl" />

          <div className="relative z-10 flex max-w-md flex-col items-center text-center">
            <Link to="/" className="mb-8">
              <BrandLockup />
            </Link>

            <div className="relative mb-8">
              <div className="absolute -inset-8 rounded-full bg-gradient-to-br from-primary/20 via-primary-glow/10 to-transparent blur-2xl" />
              <Mascot size={200} priority className="relative z-10" />
            </div>

            <h1 className="font-display text-[2.4rem] font-black leading-[1.05] tracking-[-0.04em]">
              Keep Uganda <span className="brand-gradient-text">safe together</span>
            </h1>

            <p className="mt-4 text-[15px] leading-relaxed text-muted-foreground">
              Sign in to save your reports, track your cases, and get back to the people who matter
              when it counts.
            </p>

            <p className="mt-8 text-[12px] font-medium tracking-wide text-muted-foreground">
              100% free · Encrypted · One-press SOS
            </p>
          </div>
        </div>

        {/* Right form panel */}
        <div className="flex flex-1 flex-col items-center justify-center px-5 py-6 lg:px-12">
          {/* Mobile back link */}
          <div className="mb-4 w-full max-w-sm lg:hidden">
            <Link to="/" className="inline-flex items-center gap-2 text-sm text-muted-foreground">
              <ArrowLeft className="h-4 w-4" /> Back to assistant
            </Link>
          </div>

          <div className="w-full max-w-sm">
            {/* Desktop back link */}
            <Link
              to="/"
              className="mb-8 hidden items-center gap-2 text-[13px] text-muted-foreground transition-colors hover:text-foreground lg:inline-flex"
            >
              <ArrowLeft className="h-3.5 w-3.5" /> Back to home
            </Link>

            <div className="glass-panel rounded-3xl p-6 sm:p-7">
              {/* Mobile brand */}
              <BrandLockup className="mb-5 lg:hidden" />

              {checkEmail ? (
                <div className="space-y-3 lg:mt-5">
                  <h1 className="text-lg font-semibold">Confirm your email</h1>
                  <p className="text-sm text-muted-foreground">
                    We sent a confirmation link to <span className="font-medium">{email}</span>.
                    Open it to activate your account, then come back and sign in.
                  </p>
                  <Button
                    variant="outline"
                    className="w-full rounded-full"
                    onClick={() => setCheckEmail(false)}
                  >
                    Back
                  </Button>
                </div>
              ) : useEmail ? (
                <Tabs defaultValue="signin" className="lg:mt-5">
                  <TabsList className="mb-5 grid w-full grid-cols-2 rounded-full">
                    <TabsTrigger value="signin" className="rounded-full">
                      Sign in
                    </TabsTrigger>
                    <TabsTrigger value="signup" className="rounded-full">
                      Create account
                    </TabsTrigger>
                  </TabsList>

                  <TabsContent value="signin" className="space-y-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="email">Email</Label>
                      <Input
                        id="email"
                        type="email"
                        autoComplete="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="password">Password</Label>
                      <Input
                        id="password"
                        type="password"
                        autoComplete="current-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                    </div>
                    <Button className="aurora-fill h-12 w-full rounded-full" disabled={loading} onClick={signIn}>
                      {loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                      Sign in <ArrowRight className="ml-1.5 h-4 w-4" />
                    </Button>
                  </TabsContent>

                  <TabsContent value="signup" className="space-y-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="name">Full name</Label>
                      <Input
                        id="name"
                        value={fullName}
                        maxLength={80}
                        onChange={(e) => setFullName(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="signup-email">Email</Label>
                      <Input
                        id="signup-email"
                        type="email"
                        autoComplete="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="signup-password">Password</Label>
                      <Input
                        id="signup-password"
                        type="password"
                        autoComplete="new-password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                      />
                    </div>
                    <Button className="aurora-fill h-12 w-full rounded-full" disabled={loading} onClick={signUp}>
                      {loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                      Create account <ArrowRight className="ml-1.5 h-4 w-4" />
                    </Button>
                  </TabsContent>
                  <button
                    type="button"
                    onClick={() => setUseEmail(false)}
                    className="mt-3 w-full text-center text-[12px] font-medium text-primary"
                  >
                    Use my phone number instead
                  </button>
                </Tabs>
              ) : authStep === "phone" ? (
                <div className="lg:mt-2">
                  <div className="mx-auto mb-6 grid h-16 w-16 place-items-center rounded-full aurora-fill text-primary-foreground shadow-lift">
                    <Phone className="h-7 w-7" />
                  </div>
                  <h1 className="text-center font-display text-[1.65rem] font-black leading-tight tracking-[-0.03em]">
                    What&apos;s your phone number?
                  </h1>
                  <p className="mt-2 text-center text-[13.5px] leading-relaxed text-muted-foreground">
                    Sign in, or create your free account, with your number.
                  </p>

                  <div className="mt-7">
                    <PhoneField value={phone} onChange={setPhone} autoFocus />
                  </div>

                  <p className="mt-4 text-center text-[11.5px] leading-relaxed text-muted-foreground">
                    By continuing, you agree to the{" "}
                    <Link to="/terms" className="font-medium text-primary">
                      Terms of Service
                    </Link>{" "}
                    and{" "}
                    <Link to="/privacy" className="font-medium text-primary">
                      Privacy Policy
                    </Link>
                    .
                  </p>

                  <Button
                    className="aurora-fill mt-6 h-[52px] w-full rounded-full text-[15px] font-semibold"
                    disabled={loading}
                    onClick={toPinStep}
                  >
                    Continue <ArrowRight className="ml-1.5 h-4 w-4" />
                  </Button>

                  <button
                    type="button"
                    onClick={() => setUseEmail(true)}
                    className="mt-4 w-full text-center text-[12px] font-medium text-primary"
                  >
                    Use email instead
                  </button>
                </div>
              ) : (
                <div className="lg:mt-2">
                  <button
                    type="button"
                    onClick={() => setAuthStep("phone")}
                    className="mb-5 inline-flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <ArrowLeft className="h-4 w-4" /> Change number
                  </button>
                  <h1 className="font-display text-[1.65rem] font-black leading-tight tracking-[-0.03em]">
                    Your 6-digit PIN
                  </h1>
                  <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                    For <span className="font-semibold text-foreground">+256 {formatLocalInput(phone)}</span>.
                    New to Allma? This creates your free account. Already have one? This signs you in.
                  </p>

                  <div className="mt-7 space-y-1.5">
                    <Label htmlFor="pin">6-digit PIN</Label>
                    <Input
                      id="pin"
                      type="password"
                      inputMode="numeric"
                      autoComplete="current-password"
                      autoFocus
                      placeholder="••••••"
                      maxLength={6}
                      value={password}
                      onChange={(e) =>
                        setPassword(e.target.value.replace(/\D/g, "").slice(0, 6))
                      }
                      className="h-14 rounded-2xl text-center text-2xl font-bold tracking-[0.5em]"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      Use 6 numbers you will remember. You will use this PIN to sign in.
                    </p>
                  </div>

                  <Button
                    className="aurora-fill mt-6 h-[52px] w-full rounded-full text-[15px] font-semibold"
                    disabled={loading}
                    onClick={submitPin}
                  >
                    {loading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                    Continue <ArrowRight className="ml-1.5 h-4 w-4" />
                  </Button>
                </div>
              )}

              {showAltAuth && (
                <>
                  <div className="my-4 flex items-center gap-3 text-xs text-muted-foreground">
                    <span className="h-px flex-1 bg-border" /> or{" "}
                    <span className="h-px flex-1 bg-border" />
                  </div>

                  <Button variant="outline" className="h-12 w-full rounded-full bg-background/60" disabled={loading} onClick={google}>
                    <svg viewBox="0 0 24 24" className="mr-2 h-4 w-4" aria-hidden><path fill="currentColor" d="M21.6 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.4a4.6 4.6 0 0 1-2 3v2.5h3.2c1.9-1.7 3-4.3 3-7.3zM12 22c2.7 0 5-.9 6.6-2.4l-3.2-2.5c-.9.6-2 1-3.4 1-2.6 0-4.8-1.8-5.6-4.1H3.1v2.6A10 10 0 0 0 12 22zM6.4 14c-.2-.6-.3-1.3-.3-2s.1-1.4.3-2V7.4H3.1a10 10 0 0 0 0 9.2L6.4 14zM12 5.9c1.5 0 2.8.5 3.8 1.5l2.9-2.9A10 10 0 0 0 3.1 7.4L6.4 10c.8-2.3 3-4.1 5.6-4.1z"/></svg>
                    Continue with Google
                  </Button>
                  <Button variant="ghost" className="mt-2 w-full rounded-full" asChild>
                    <Link to="/">Continue as guest</Link>
                  </Button>
                </>
              )}
            </div>

            <p className="mt-4 text-center text-[10px] leading-relaxed text-muted-foreground/80">{DISCLAIMER}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

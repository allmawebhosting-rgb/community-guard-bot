import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Bell,
  BookOpen,
  ChevronRight,
  FileText,
  Home,
  LogOut,
  MapPin,
  MessageSquare,
  Menu,
  Moon,
  Plus,
  Shield,
  Sun,
  UserRound,
  X,
  PhoneCall,
  PhoneOff,
  Users,
  PackageSearch,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { MascotAvatar } from "@/components/allma/mascot";
import { BrandLockup } from "@/components/allma/brand";
import { NotificationsBell } from "@/components/allma/notifications-bell";
import { ConnectionRequestsBanner } from "@/components/allma/safety-network/connection-requests-banner";
import { BackgroundCallPrompt } from "@/components/allma/calls/background-call-prompt";
import { SosButton } from "@/components/allma/sos-button";
import { useSosStatusLine } from "@/components/allma/sos-header-status";
import { useActiveSos } from "@/lib/sos-active";
import { getAgentActivity, subscribeAgentActivity } from "@/lib/agent-activity";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { useTheme } from "@/lib/theme";
import { createThread, threadsQueryOptions } from "@/lib/threads";
import { QUICK_ACTIONS } from "@/lib/allma";
import { cn } from "@/lib/utils";
import { myAdminRoleQuery, myOfficerQuery } from "@/lib/police";

// Police command is only for officers and admins, never ordinary citizens.
function useCanSeePolice() {
  const { user } = useAuth();
  const enabled = Boolean(user?.id);
  const { data: officer } = useQuery({ ...myOfficerQuery, enabled });
  const { data: isAdmin = false } = useQuery({ ...myAdminRoleQuery, enabled });
  return enabled && (Boolean(officer) || isAdmin);
}

type TabPath = "/chat" | "/alerts" | "/reports" | "/safety-network" | "/profile" | "/calls" | "/lost-found" | "/blog";

const NAV_ITEMS: { label: string; desc: string; tone: string; to: TabPath; icon: typeof Home }[] = [
  { label: "Home", desc: "Chat with Allma", tone: "bg-chat-user text-chat-accent", to: "/chat", icon: Home },
  { label: "Alerts", desc: "Community safety alerts", tone: "bg-amber-500/12 text-amber-600", to: "/alerts", icon: Bell },
  { label: "Reports", desc: "Your reports & cases", tone: "bg-primary/10 text-primary", to: "/reports", icon: FileText },
  { label: "Safety Network", desc: "Your emergency contacts", tone: "bg-destructive/10 text-destructive", to: "/safety-network", icon: Users },
  { label: "Profile", desc: "Account & settings", tone: "bg-sky-500/12 text-sky-600", to: "/profile", icon: UserRound },
  { label: "Emergency calls", desc: "Call history", tone: "bg-destructive/10 text-destructive", to: "/calls", icon: PhoneCall },
  { label: "Lost & Found", desc: "Lost and found items", tone: "bg-orange-500/12 text-orange-600", to: "/lost-found", icon: PackageSearch },
  { label: "Safety Journal", desc: "Stories & safety tips", tone: "bg-emerald-500/12 text-emerald-600", to: "/blog", icon: BookOpen },
];

/* ─── Desktop Sidebar ──────────────────────────────────────────────────── */
function DesktopSidebar() {
  const canSeePolice = useCanSeePolice();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user, isAuthenticated, signOut } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { data: threads = [] } = useQuery({ ...threadsQueryOptions(), enabled: isAuthenticated });
  const isHome = pathname === "/chat" || pathname.startsWith("/chat/");

  const name = (user?.user_metadata?.full_name as string | undefined) ?? user?.email ?? "Guest";
  const initials = name
    .split(" ")
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

  const newChat = async () => {
    if (!isAuthenticated) {
      navigate({ to: "/auth" });
      return;
    }
    try {
      const thread = await createThread();
      await queryClient.invalidateQueries({ queryKey: ["threads"] });
      navigate({ to: "/chat/$threadId", params: { threadId: thread.id } });
    } catch {
      toast.error("Could not start a new conversation.");
    }
  };

  return (
    <aside className="no-print hidden lg:flex lg:flex-col lg:w-[260px] lg:shrink-0 lg:border-r lg:border-border/60 lg:bg-sidebar lg:fixed lg:inset-y-0 lg:z-30 lg:overflow-hidden">
      {/* Top: Brand */}
      <div className="relative shrink-0 overflow-hidden px-5 pb-5 pt-5 border-b border-border/40">
        <div className="signal-streak pointer-events-none absolute inset-0 opacity-60" />
        <div className="relative">
          <Link to="/chat">
            <BrandLockup />
          </Link>
        </div>
      </div>

      {/* Nav Links */}
      <nav className="shrink-0 px-3 pb-3 space-y-0.5">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = item.to === "/chat" ? isHome : pathname === item.to;
          return (
            <Link
              key={item.to}
              to={item.to}
              className={cn(
                "flex items-center gap-3 rounded-xl px-3 py-2.5 text-[13.5px] font-semibold transition-all",
                active
                  ? "bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
            >
              <Icon className={cn("h-4 w-4 shrink-0", active && "text-primary")} />
              {item.label}
              {active && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-primary" />}
            </Link>
          );
        })}
        <Link
          to="/nearby"
          className={cn(
            "flex items-center gap-3 rounded-xl px-3 py-2.5 text-[13.5px] font-semibold transition-all",
            pathname === "/nearby"
              ? "bg-primary/10 text-primary"
              : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <MapPin className="h-4 w-4 shrink-0" />
          Nearby Help
          {pathname === "/nearby" && (
            <span className="ml-auto h-1.5 w-1.5 rounded-full bg-primary" />
          )}
        </Link>
        <Link
          to="/responder"
          className={cn(
            "flex items-center gap-3 rounded-xl px-3 py-2.5 text-[13.5px] font-semibold transition-all",
            pathname === "/responder"
              ? "bg-primary/10 text-primary"
              : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <Users className="h-4 w-4 shrink-0" />
          Community responder
          {pathname === "/responder" && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-primary" />}
        </Link>
        {canSeePolice && (
<Link
          to="/police"
          className={cn(
            "flex items-center gap-3 rounded-xl px-3 py-2.5 text-[13.5px] font-semibold transition-all",
            pathname === "/police" || pathname.startsWith("/police/")
              ? "bg-primary/10 text-primary"
              : "text-muted-foreground hover:bg-accent hover:text-foreground",
          )}
        >
          <Shield className="h-4 w-4 shrink-0" />
          Police command
          {(pathname === "/police" || pathname.startsWith("/police/")) && (
            <span className="ml-auto h-1.5 w-1.5 rounded-full bg-primary" />
          )}
        </Link>
)}
      </nav>

      {/* New chat + thread list */}
      <div className="flex min-h-0 flex-1 flex-col border-t border-border/40 px-3 py-3 overflow-hidden">
        <button
          type="button"
          onClick={newChat}
          className="mb-3 flex w-full items-center justify-center gap-2 rounded-xl border border-border/60 bg-card/50 py-2 text-[12.5px] font-semibold text-muted-foreground transition-all hover:border-primary/40 hover:bg-primary/5 hover:text-primary"
        >
          <Plus className="h-3.5 w-3.5" /> New conversation
        </button>

        <p className="mb-1.5 px-2 text-[10.5px] font-semibold uppercase tracking-[0.18em] text-muted-foreground/50">
          Recent
        </p>

        <div className="min-h-0 flex-1 overflow-y-auto space-y-0.5 scrollbar-thin">
          {!isAuthenticated ? (
            <p className="px-2 pt-4 text-center text-[12px] text-muted-foreground/60">
              Sign in to keep conversations
            </p>
          ) : threads.length === 0 ? (
            <div className="flex flex-col items-center gap-2 pt-6 text-center">
              <MessageSquare className="h-6 w-6 text-muted-foreground/25" />
              <p className="text-[12px] text-muted-foreground/60">No conversations yet</p>
            </div>
          ) : (
            threads.slice(0, 20).map((thread) => (
              <Link
                key={thread.id}
                to="/chat/$threadId"
                params={{ threadId: thread.id }}
                className={cn(
                  "flex items-center gap-2 rounded-lg px-3 py-2 text-[12.5px] transition-all group",
                  pathname === `/chat/${thread.id}`
                    ? "bg-primary/10 text-primary font-medium"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0 opacity-60" />
                <span className="truncate">{thread.title}</span>
              </Link>
            ))
          )}
        </div>
      </div>

      {/* Bottom: user + theme */}
      <div className="shrink-0 border-t border-border/40 p-3">
        {isAuthenticated ? (
          <div className="flex items-center gap-2.5 rounded-xl border border-border/50 bg-card/50 px-3 py-2.5">
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-gradient-to-br from-primary to-primary-glow text-[11px] font-bold text-primary-foreground">
              {initials || "A"}
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-[12.5px] font-semibold leading-tight">{name}</p>
              <p className="text-[10px] text-muted-foreground">Community member</p>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Toggle theme"
                onClick={toggleTheme}
                className="grid h-7 w-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                {theme === "dark" ? (
                  <Sun className="h-3.5 w-3.5" />
                ) : (
                  <Moon className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                aria-label="Sign out"
                onClick={async () => {
                  await signOut();
                  navigate({ to: "/auth", replace: true });
                }}
                className="grid h-7 w-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <Button size="sm" className="flex-1 rounded-xl text-[12.5px]" asChild>
              <Link to="/auth">
                <UserRound className="mr-1.5 h-3.5 w-3.5" />
                Sign in
              </Link>
            </Button>
            <button
              type="button"
              aria-label="Toggle theme"
              onClick={toggleTheme}
              className="grid h-8 w-8 place-items-center rounded-xl border border-border/60 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {theme === "dark" ? (
                <Sun className="h-3.5 w-3.5" />
              ) : (
                <Moon className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        )}
        <nav
          aria-label="Legal and support"
          className="mt-2.5 flex flex-wrap gap-x-2.5 gap-y-1 px-1 text-[10.5px] text-muted-foreground"
        >
          <Link to="/help" className="transition-colors hover:text-foreground">Help</Link>
          <Link to="/safety" className="transition-colors hover:text-foreground">Safety</Link>
          <Link to="/privacy" className="transition-colors hover:text-foreground">Privacy</Link>
          <Link to="/terms" className="transition-colors hover:text-foreground">Terms</Link>
          <Link to="/contact" className="transition-colors hover:text-foreground">Contact</Link>
        </nav>
      </div>
    </aside>
  );
}



/* ─── Mobile side drawer ───────────────────────────────────────────────── */
function SideDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  const canSeePolice = useCanSeePolice();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { user, isAuthenticated, signOut } = useAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { data: threads = [] } = useQuery({
    ...threadsQueryOptions(),
    enabled: isAuthenticated && open,
  });
  const [tab, setTab] = useState<"menu" | "chats">("menu");

  const name = (user?.user_metadata?.full_name as string | undefined) ?? user?.email ?? "Guest";
  const initials = name
    .split(" ")
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

  const startPrompt = (prompt: string) => {
    onClose();
    navigate({ to: "/chat", search: { q: prompt } });
  };

  const newChat = async () => {
    if (!isAuthenticated) {
      onClose();
      navigate({ to: "/auth" });
      return;
    }
    try {
      const thread = await createThread();
      await queryClient.invalidateQueries({ queryKey: ["threads"] });
      onClose();
      navigate({ to: "/chat/$threadId", params: { threadId: thread.id } });
    } catch {
      toast.error("Could not start a new conversation.");
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            key="backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm lg:hidden"
            onClick={onClose}
          />
          <motion.aside
            key="panel"
            initial={{ x: "-100%" }}
            animate={{ x: 0 }}
            exit={{ x: "-100%" }}
            transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            className="fixed inset-y-0 left-0 z-50 flex w-[86vw] max-w-sm flex-col border-r border-border/60 bg-sidebar pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] lg:hidden"
          >
            <div className="relative shrink-0 overflow-hidden px-5 pb-4 pt-5">
              <div className="signal-streak pointer-events-none absolute inset-0" />
              <div className="relative flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <MascotAvatar className="h-11 w-11" />
                  <div className="min-w-0 leading-tight">
                    <p className="brand-gradient-text truncate font-display text-[15px] font-black">
                      ALLMA
                    </p>
                    <p className="truncate text-[10px] font-semibold uppercase tracking-[0.24em] text-muted-foreground">
                      Safety AI
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close menu"
                  className="grid h-8 w-8 place-items-center rounded-full bg-card text-muted-foreground transition-colors hover:text-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {isAuthenticated ? (
                <div className="relative mt-4 flex items-center gap-3 rounded-2xl border border-border/60 bg-card px-3 py-2.5 shadow-soft">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-primary to-primary-glow text-[11px] font-bold text-primary-foreground">
                    {initials || "A"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] font-semibold">{name}</p>
                    <p className="text-[10px] text-muted-foreground">Community member</p>
                  </div>
                  <button
                    type="button"
                    aria-label="Sign out"
                    onClick={async () => {
                      await signOut();
                      onClose();
                      navigate({ to: "/auth", replace: true });
                    }}
                    className="grid h-7 w-7 place-items-center rounded-full bg-background/60 text-muted-foreground transition-colors hover:text-foreground"
                  >
                    <LogOut className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <Button
                  className="relative mt-4 w-full rounded-2xl"
                  size="sm"
                  asChild
                  onClick={onClose}
                >
                  <Link to="/auth">
                    <UserRound className="mr-1.5 h-4 w-4" /> Sign in to save reports
                  </Link>
                </Button>
              )}
            </div>

            <div className="flex shrink-0 gap-4 border-b border-border/60 px-5">
              {(["menu", "chats"] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={cn(
                    "border-b-2 pb-2 text-[13px] font-semibold capitalize transition-colors",
                    tab === key
                      ? "border-primary text-primary"
                      : "border-transparent text-muted-foreground",
                  )}
                >
                  {key}
                </button>
              ))}
            </div>

            {tab === "menu" ? (
              <nav className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain p-3 touch-pan-y [-webkit-overflow-scrolling:touch]">
                {NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const active =
                    item.to === "/chat"
                      ? pathname === "/chat" || pathname.startsWith("/chat/")
                      : pathname === item.to;

                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      onClick={onClose}
                      className={cn(
                        "flex items-center gap-3 rounded-2xl px-2 py-2 transition-colors hover:bg-accent",
                        active ? "bg-primary/10 text-primary" : "text-foreground",
                      )}
                    >
                      <span className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-2xl", item.tone)}>
                        <Icon className="h-[18px] w-[18px]" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-semibold leading-tight">{item.label}</span>
                        <span className="block truncate text-[11px] leading-tight text-muted-foreground">{item.desc}</span>
                      </span>
                      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50" />
                    </Link>
                  );
                })}
                {canSeePolice && (
<Link
                  to="/police"
                  onClick={onClose}
                  className={cn(
                    "flex items-center gap-3 rounded-2xl px-2 py-2.5 transition-colors hover:bg-accent",
                    pathname === "/police" || pathname.startsWith("/police/")
                      ? "bg-primary/10 text-primary"
                      : "text-foreground",
                  )}
                >
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-slate-500/12 text-slate-600">
                    <Shield className="h-[18px] w-[18px]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold leading-tight">Police command</span>
                    <span className="block truncate text-[11px] leading-tight text-muted-foreground">Officer console</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50" />
                </Link>
)}
                <Link
                  to="/nearby"
                  onClick={onClose}
                  className="flex items-center gap-3 rounded-2xl px-2 py-2.5 hover:bg-accent"
                >
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-teal-500/12 text-teal-600">
                    <MapPin className="h-[18px] w-[18px]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold leading-tight">Nearby help</span>
                    <span className="block truncate text-[11px] leading-tight text-muted-foreground">Clinics, police & more near you</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50" />
                </Link>
                
                <Link
                  to="/responder"
                  onClick={onClose}
                  className={cn(
                    "flex items-center gap-3 rounded-2xl px-2 py-2.5 transition-colors hover:bg-accent",
                    pathname === "/responder" ? "bg-primary/10 text-primary" : "text-foreground",
                  )}
                >
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-indigo-500/12 text-indigo-600">
                    <Users className="h-[18px] w-[18px]" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold leading-tight">Community responder</span>
                    <span className="block truncate text-[11px] leading-tight text-muted-foreground">Help people near you</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50" />
                </Link>
                <p className="px-2 pb-1 pt-4 text-[10px] font-bold uppercase tracking-[0.18em] text-muted-foreground">
                  Quick actions
                </p>
                {QUICK_ACTIONS.map((action) => (
                  <button
                    key={action.id}
                    type="button"
                    onClick={() => startPrompt(action.prompt)}
                    className="flex w-full items-center gap-3 rounded-2xl px-2 py-2 text-left transition-colors hover:bg-accent"
                  >
                    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl border border-border/60 bg-card text-lg shadow-sm">
                      {action.emoji}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-semibold leading-tight">{action.label}</span>
                      <span className="block truncate text-[11px] leading-tight text-muted-foreground">
                        {action.description}
                      </span>
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/50" />
                  </button>
                ))}
              </nav>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col p-3">
                <button
                  type="button"
                  onClick={newChat}
                  className="mb-2 flex w-full items-center justify-center gap-2 rounded-2xl bg-gradient-to-br from-primary to-primary-glow py-2.5 text-[13px] font-semibold text-primary-foreground shadow-soft"
                >
                  <Plus className="h-4 w-4" /> New chat
                </button>
                <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain touch-pan-y [-webkit-overflow-scrolling:touch]">
                  {!isAuthenticated ? (
                    <p className="px-2 pt-6 text-center text-sm text-muted-foreground">
                      Sign in to keep your conversations.
                    </p>
                  ) : threads.length === 0 ? (
                    <div className="flex flex-col items-center gap-2 pt-8 text-center">
                      <MessageSquare className="h-8 w-8 text-muted-foreground/30" />
                      <p className="text-sm text-muted-foreground">No conversations yet.</p>
                    </div>
                  ) : (
                    threads.map((thread) => (
                      <Link
                        key={thread.id}
                        to="/chat/$threadId"
                        params={{ threadId: thread.id }}
                        onClick={onClose}
                        className="block truncate rounded-xl px-3 py-2 text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      >
                        {thread.title}
                      </Link>
                    ))
                  )}
                </div>
              </div>
            )}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}

/* ─── AppShell ─────────────────────────────────────────────────────────── */
export function AppShell({ children, title }: { children: ReactNode; title?: string }) {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const { isAuthenticated } = useAuth();
  const isChat = pathname === "/" || pathname === "/chat" || pathname.startsWith("/chat/");
  const activeSos = useActiveSos();
  const activity = useSyncExternalStore(subscribeAgentActivity, getAgentActivity, getAgentActivity);
  const sosStatus = useSosStatusLine(activeSos ?? null);


  useEffect(() => {
    document.documentElement.classList.toggle("viewport-locked", isChat);
    document.body.classList.toggle("viewport-locked", isChat);

    return () => {
      document.documentElement.classList.remove("viewport-locked");
      document.body.classList.remove("viewport-locked");
    };
  }, [isChat]);

  // Keep the chat shell exactly as tall as the *visible* viewport and pinned
  // to its top. iOS Safari does not shrink 100dvh when the keyboard opens.
  // The shell is positioned with `top`, not a transform — a transformed
  // ancestor also breaks fixed-position children like the drawer. How a
  // fixed element tracks the visible viewport differs between iOS versions:
  // some pan the layout viewport (a fixed shell is left behind), others keep
  // fixed elements glued to the visible screen (adding the pan offset again
  // then double-counts it and pushes the shell down — a band at the top and
  // the content sunk behind the keyboard). So after every settle we measure
  // the shell's real on-screen position and correct --app-top by the error:
  // the shell ends up flush with the visible top either way, with the
  // content lifted right above the keyboard.
  const shellRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!isChat) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    let settleTimer: number | undefined;
    let currentTop = 0;
    const setTop = (px: number) => {
      currentTop = px;
      root.style.setProperty("--app-top", `${Math.round(px)}px`);
    };
    const isEditing = () => {
      const ae = document.activeElement as HTMLElement | null;
      return !!ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
    };
    const update = () => {
      root.style.setProperty("--app-h", `${Math.round(vv.height)}px`);
      root.classList.toggle("kb-open", isEditing());
      if (isEditing()) {
        // While typing, iOS pans the visible screen up over the page. Follow
        // the pan so the shell stays on the visible screen and the composer
        // stays docked above the keyboard instead of jumping into the sky.
        setTop(vv.offsetTop);
      } else {
        // No keyboard: the shell belongs at the very top. Force any leftover
        // pan back to zero so the layout can never stay displaced.
        setTop(0);
        if (window.scrollY > 0) window.scrollTo(0, 0);
      }
    };
    const correct = () => {
      // Only meaningful while the keyboard is up: nudge --app-top so the
      // shell's measured top lands exactly on the visible viewport top.
      if (!isEditing()) return;
      const shell = shellRef.current;
      if (!shell) return;
      const drift = shell.getBoundingClientRect().top;
      if (Math.abs(drift) > 2) {
        const next = Math.min(900, Math.max(-400, currentTop - drift));
        if (Math.abs(next - currentTop) > 1) setTop(next);
      }
    };
    // Keep the conversation glued to its latest message when the keyboard
    // opens — the native-chat behaviour. Armed only when the composer (a
    // TEXTAREA) takes focus while the list is already near the bottom, so
    // someone reading older messages is never yanked down.
    let glueArmed = false;
    const findScroller = (): HTMLElement | null => {
      const canvas = document.querySelector(".chat-canvas");
      if (!canvas) return null;
      let best: HTMLElement | null = null;
      canvas.querySelectorAll<HTMLElement>(".overflow-y-auto").forEach((el) => {
        if (el.clientHeight > 100 && el.scrollHeight > el.clientHeight + 40) {
          if (!best || el.scrollHeight > best.scrollHeight) best = el;
        }
      });
      return best;
    };
    const armGlue = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t || t.tagName !== "TEXTAREA") {
        glueArmed = false;
        return;
      }
      const scroller = findScroller();
      glueArmed =
        !!scroller &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 180;
    };
    const glue = () => {
      if (!glueArmed || !isEditing()) return;
      const scroller = findScroller();
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    };
    const onFocusIn = (e: FocusEvent) => {
      armGlue(e);
      updateSettled();
    };
    const updateSettled = () => {
      update();
      window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        update();
        correct();
        glue();
      }, 400);
    };
    update();
    vv.addEventListener("resize", updateSettled);
    vv.addEventListener("scroll", update);
    window.addEventListener("focusin", onFocusIn);
    window.addEventListener("focusout", updateSettled);
    return () => {
      vv.removeEventListener("resize", updateSettled);
      vv.removeEventListener("scroll", update);
      window.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("focusout", updateSettled);
      window.clearTimeout(settleTimer);
      root.classList.remove("kb-open");
      root.style.removeProperty("--app-h");
      root.style.removeProperty("--app-top");
    };
  }, [isChat]);

  return (
    <div
      ref={shellRef}
      className={cn(
        "flex w-full min-w-0 overflow-x-hidden bg-background",
        isChat
          ? "fixed inset-x-0 top-[var(--app-top,0px)] h-[var(--app-h,100dvh)] max-h-[var(--app-h,100dvh)] overflow-hidden [overflow:clip]"
          : "relative min-h-[100dvh]",
      )}
    >
      <div className="signal-streak pointer-events-none fixed inset-0 -z-10 opacity-70" />

      {/* Desktop persistent sidebar */}
      <DesktopSidebar />

      {/* Content column — shifts right on desktop to clear the sidebar */}
      <div
        className={cn(
          "relative flex min-w-0 flex-1 flex-col lg:ml-[260px]",
          isChat ? "min-h-0 overflow-hidden [overflow:clip]" : "min-h-[100dvh]",
        )}
      >
        {/* Mobile-only header */}
        <header className={cn("app-mobile-header no-print z-30 lg:hidden", isChat ? "pointer-events-none absolute inset-x-0 top-0 bg-transparent" : "sticky top-0 bg-gradient-to-b from-background via-background/85 to-transparent", !isChat && activeSos && "sos-header-active border-b border-destructive/40")}>
          {isChat && <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-background via-background/70 to-transparent" />}
          <div className={cn("relative mx-auto grid w-full max-w-2xl grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-3 sm:gap-3 sm:px-4", isChat ? "min-h-[124px] py-1.5" : activeSos ? "min-h-[92px] py-1.5" : "min-h-[76px] py-1.5")}>
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label="Open menu"
              className="pointer-events-auto grid h-11 w-11 place-items-center rounded-full border border-border/40 bg-background/85 text-muted-foreground shadow-sm backdrop-blur transition-colors hover:bg-accent hover:text-foreground"
            >
              <Menu className="h-5 w-5" />
            </button>

            {isChat ? <div className="flex w-full min-w-0 flex-col items-center justify-center gap-1">
              <span className={cn("inline-flex", (activity || sosStatus?.live) && "bot-working")}>
                <MascotAvatar bare className={cn("h-16 w-16", activity && "bot-working-ring", !activity && sosStatus?.live && "sos-header-ring")} />
              </span>
              <div className="flex min-w-0 max-w-full flex-col items-center gap-0.5 rounded-2xl border border-border/40 bg-background/85 px-3 py-1 shadow-sm backdrop-blur">
              <p className="max-w-full truncate text-[13px] font-bold leading-tight">Allma</p>
              {activity ? (
                <p className="flex w-full min-w-0 items-center justify-center gap-1.5 text-[11px] font-semibold leading-tight text-chat-accent" role="status" aria-live="polite">
                  <span className="flex shrink-0 items-center gap-[3px]" aria-hidden>
                    <span className="h-1 w-1 animate-bounce rounded-full bg-current" style={{ animationDelay: "0ms" }} />
                    <span className="h-1 w-1 animate-bounce rounded-full bg-current" style={{ animationDelay: "150ms" }} />
                    <span className="h-1 w-1 animate-bounce rounded-full bg-current" style={{ animationDelay: "300ms" }} />
                  </span>
                  <span className="min-w-0 truncate">{activity}</span>
                </p>
              ) : sosStatus ? (
                <p className={cn("flex w-full min-w-0 items-center justify-center gap-1.5 text-[11px] font-semibold leading-tight", sosStatus.live ? "text-destructive" : "text-muted-foreground")} role="status" aria-live="polite">
                  {sosStatus.live ? <PhoneCall className="h-3 w-3 shrink-0 animate-pulse" /> : <PhoneOff className="h-3 w-3 shrink-0" />}
                  <span className="min-w-0 truncate">{sosStatus.line}</span>
                </p>
              ) : (
                <p className="flex items-center gap-1.5 text-[11px] leading-tight text-muted-foreground">
                  <span className="online-pulse inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
                  Online
                </p>
              )}
              </div>
            </div> : <div className="flex min-w-0 flex-col items-center justify-center gap-1">
              <MascotAvatar className="h-11 w-11" />
              <p className="flex max-w-full items-center gap-1.5 text-[13px] font-bold leading-none">
                <span className="truncate">{title ?? "Allma"}</span>
                <span className="online-pulse inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-success" />
              </p>
              {sosStatus ? (
                <p className={cn("flex max-w-full items-center gap-1.5 text-[11px] font-semibold leading-tight", sosStatus.live ? "text-destructive" : "text-muted-foreground")}>
                  {sosStatus.live ? <PhoneCall className="h-3 w-3 shrink-0 animate-pulse" /> : <PhoneOff className="h-3 w-3 shrink-0" />}
                  <span className="min-w-0 truncate">{sosStatus.line}</span>
                </p>
              ) : null}
            </div>}

            <div className="pointer-events-auto">
            {isChat ? (
              <SosButton inline />
            ) : isAuthenticated ? (
              <NotificationsBell />
            ) : (
              <span className="h-9 w-9" aria-hidden="true" />
            )}
            </div>
          </div>

        </header>

        {/* Desktop top bar — branding strip + status */}
        <header className={cn("no-print sticky top-0 z-30 hidden border-b border-border/40 bg-background/80 backdrop-blur-xl lg:flex", activeSos && "sos-header-active border-destructive/40")}>
          <div className={cn("flex w-full items-center justify-between gap-4 px-6", "h-13")}>
            {activeSos ? <div className="flex min-w-0 items-center gap-2.5">
              <span className={cn("inline-block h-2 w-2 shrink-0 rounded-full", sosStatus?.live ? "animate-pulse bg-destructive" : "bg-muted-foreground")} />
              <span className="shrink-0 text-[13px] font-semibold text-foreground/80">Shared emergency conversation</span>
              <span className={cn("min-w-0 truncate text-[12px]", sosStatus?.live ? "font-semibold text-destructive" : "text-muted-foreground")}>— {sosStatus?.line ?? "SOS active"}</span>
            </div> : <div className="flex items-center gap-2.5">
              <span className="online-pulse inline-block h-2 w-2 rounded-full bg-success" />
              <span className="text-[13px] font-semibold text-foreground/80">
                {title ?? "Allma Safety AI"}
              </span>
              <span className="text-[12px] text-muted-foreground">— {activity ?? "Online & ready"}</span>
            </div>}
            <div className="flex items-center gap-3 text-[12px] text-muted-foreground">
              <span className="flex items-center gap-1.5 rounded-full border border-border/50 bg-card/50 px-3 py-1">
                🇺🇬 Uganda Coverage
              </span>
              {isAuthenticated && <NotificationsBell />}
              {isChat && <SosButton inline />}
            </div>
          </div>
        </header>

        {isAuthenticated && !isChat && <ConnectionRequestsBanner />}
        {isAuthenticated &&
          !isChat &&
          !pathname.startsWith("/safety-network") &&
          !pathname.startsWith("/calls") &&
          !pathname.startsWith("/profile") && (
          <div className="no-print mx-auto w-full max-w-2xl px-3 pt-3 sm:px-4 lg:max-w-4xl">
            <BackgroundCallPrompt compact />
          </div>
        )}

        {/* Main content — no max-w constraint; children control their own width */}
        <main className={cn("flex min-h-0 flex-1 flex-col", isChat && "overflow-hidden [overflow:clip]")}>

          {children}
        </main>
      </div>

      {/* Mobile drawer */}
      <SideDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />

      {/* One emergency control shared by every app-shell screen. */}
      {!isChat && <SosButton />}

      {/* The call overlay is mounted once in __root. */}

    </div>
  );
}

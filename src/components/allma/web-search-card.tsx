import { ExternalLink, Globe, Loader2 } from "lucide-react";

export type WebSearchSource = {
  title?: string;
  link?: string;
  snippet?: string;
  source?: string;
  published?: string | null;
};

export type WebSearchImage = {
  title?: string;
  imageUrl?: string;
  link?: string;
};

function safeHttpLink(link: string | undefined): string | null {
  if (!link) return null;
  try {
    const url = new URL(link);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function hostOf(link: string): string | null {
  try {
    return new URL(link).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function webSearchSources(output: Record<string, unknown> | undefined): Array<WebSearchSource & { href: string }> {
  const rows = Array.isArray(output?.results) ? (output.results as WebSearchSource[]) : [];
  return rows
    .map((row) => ({ ...row, href: safeHttpLink(row.link) }))
    .filter((row): row is WebSearchSource & { href: string } => Boolean(row.href));
}

export function webSearchImages(output: Record<string, unknown> | undefined): Array<WebSearchImage & { src: string; href: string }> {
  const rows = Array.isArray(output?.images) ? (output.images as WebSearchImage[]) : [];
  return rows
    .map((row) => ({ ...row, src: safeHttpLink(row.imageUrl) ?? "", href: safeHttpLink(row.link) ?? "" }))
    .filter((row): row is WebSearchImage & { src: string; href: string } => Boolean(row.src) && Boolean(row.href));
}

/** Rich results under a live-search answer: image strip, then source rows with favicons. */
export function WebSearchCard({
  running,
  output,
}: {
  running?: boolean;
  output?: Record<string, unknown>;
}) {
  if (running) {
    return (
      <div role="status" className="inline-flex items-center gap-2 rounded-full border bg-background px-3 py-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" aria-hidden />
        Searching Google…
      </div>
    );
  }
  const sources = webSearchSources(output);
  const images = webSearchImages(output);
  if (!sources.length && !images.length) return null;
  return (
    <section aria-label="Sources" className="space-y-2.5">
      {images.length ? (
        <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {images.map((image) => (
            <a
              key={image.src}
              href={image.href}
              target="_blank"
              rel="noopener noreferrer nofollow"
              title={image.title}
              className="relative h-24 w-32 shrink-0 overflow-hidden rounded-xl border bg-muted shadow-sm transition hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <img
                src={image.src}
                alt={image.title ?? ""}
                loading="lazy"
                className="h-full w-full object-cover"
                onError={(e) => {
                  const anchor = e.currentTarget.closest("a");
                  if (anchor) anchor.style.display = "none";
                }}
              />
            </a>
          ))}
        </div>
      ) : null}
      {sources.length ? (
        <>
          <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            <Globe className="size-3" aria-hidden />
            Sources
          </p>
          <ul className="divide-y divide-border/60 overflow-hidden rounded-2xl border bg-background shadow-sm">
            {sources.map((source, index) => {
              const host = hostOf(source.href);
              return (
                <li key={source.href}>
                  <a
                    href={source.href}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="flex items-start gap-2.5 px-3 py-2.5 transition hover:bg-muted/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
                  >
                    <span className="relative mt-0.5 grid size-6 shrink-0 place-items-center overflow-hidden rounded-md bg-muted text-[10px] font-bold text-muted-foreground">
                      {index + 1}
                      {host ? (
                        <img
                          src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`}
                          alt=""
                          loading="lazy"
                          className="absolute inset-0 h-full w-full bg-background object-contain p-[3px]"
                          onError={(e) => {
                            e.currentTarget.style.display = "none";
                          }}
                        />
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline gap-1.5">
                        <span className="shrink-0 text-[13px] font-semibold">{source.source || host}</span>
                        {source.title ? (
                          <span className="min-w-0 truncate text-[13px] text-muted-foreground">{source.title}</span>
                        ) : null}
                      </span>
                      {source.snippet ? (
                        <span className="mt-0.5 line-clamp-2 block text-xs leading-snug text-muted-foreground">
                          {source.snippet}
                        </span>
                      ) : null}
                    </span>
                    <ExternalLink className="mt-1 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  </a>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
    </section>
  );
}

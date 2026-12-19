"use client";
/** MotionLink — Next.js Link enhanced with the browser View Transitions API
 *  so navigating between `/` (Landing) and `/privacy` cross-fades/slides smoothly
 *  on supported browsers and falls back cleanly elsewhere (including non-router unit tests). */
import Link, { type LinkProps } from "next/link";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { useCallback, useContext, type AnchorHTMLAttributes, type MouseEvent } from "react";

type ViewTransitionDoc = Document & {
  startViewTransition?: (
    arg: (() => void | Promise<void>) | { update: () => void | Promise<void>; types?: string[] },
  ) => { finished: Promise<void> };
};

export interface MotionLinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, keyof LinkProps>,
    LinkProps {
  direction?: "forward" | "back";
}

export function MotionLink({
  href,
  direction = "forward",
  onClick,
  replace,
  scroll,
  ...rest
}: MotionLinkProps) {
  // Read AppRouterContext safely so MotionLink never throws outside Next.js App Router (e.g. renderToString / Vitest)
  const router = useContext(AppRouterContext);

  const handleClick = useCallback(
    (e: MouseEvent<HTMLAnchorElement>) => {
      onClick?.(e);
      if (
        e.defaultPrevented ||
        !router ||
        e.button !== 0 ||
        e.metaKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.altKey ||
        rest.target === "_blank"
      ) {
        return;
      }

      const target = typeof href === "string" ? href : href.pathname ?? "";
      if (!target || target.startsWith("#") || target.startsWith("http")) return;

      const doc = typeof document !== "undefined" ? (document as ViewTransitionDoc) : null;
      if (!doc || typeof doc.startViewTransition !== "function") return;

      const reduce =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

      e.preventDefault();
      const navigate = () => {
        if (replace) router.replace(target, { scroll });
        else router.push(target, { scroll });
      };

      const root = doc.documentElement;
      root.dataset.pageTransition = reduce ? "fade" : direction;
      const cleanup = () => {
        delete root.dataset.pageTransition;
      };

      try {
        const vt = doc.startViewTransition({
          update: navigate,
          types: [reduce ? "nav-fade" : direction === "back" ? "nav-back" : "nav-forward"],
        });
        vt.finished.finally(cleanup);
      } catch {
        try {
          const vt = doc.startViewTransition(navigate);
          vt.finished.finally(cleanup);
        } catch {
          cleanup();
          navigate();
        }
      }
    },
    [direction, href, onClick, replace, rest.target, router, scroll],
  );

  return <Link href={href} replace={replace} scroll={scroll} onClick={handleClick} {...rest} />;
}

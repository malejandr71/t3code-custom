import okaabIconDarkUrl from "../../assets/okaab/okaab-icon-dark.png";
import okaabLogoUrl from "../../assets/okaab/okaab-logo-128.png";
import { cn } from "../../lib/utils";

export function OkaabLogo({
  variant = "transparent",
  className,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- product brand name
  alt = "Okaab Code",
}: {
  readonly variant?: "transparent" | "dark";
  readonly className?: string;
  readonly alt?: string;
}) {
  return (
    <img
      src={variant === "dark" ? okaabIconDarkUrl : okaabLogoUrl}
      alt={alt}
      draggable={false}
      className={cn(
        "shrink-0 select-none object-contain",
        variant === "dark" && "rounded-md",
        className,
      )}
    />
  );
}

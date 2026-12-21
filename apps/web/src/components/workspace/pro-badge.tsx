import type { DirectoryUser, User } from "@ember/protocol";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** Whether someone is a pro, as the people directory lists them: the single sign-on provider has them in the pro group. */
export const isPro = (user: User & Pick<DirectoryUser, "pro">) => user.pro === true;

/** The badge after a pro's name, drawn as the Agent badge is (agent-badge.tsx), as a word after a space for screen readers. */
export function ProBadge({ className }: { className?: string }) {
  return (
    <>
      {" "}
      <Badge
        variant="secondary"
        data-badge="pro"
        className={cn("bg-foreground/8 px-1.5 py-0 text-[10px] leading-4 font-semibold tracking-wider text-message-muted uppercase", className)}
      >
        Pro
      </Badge>
    </>
  );
}

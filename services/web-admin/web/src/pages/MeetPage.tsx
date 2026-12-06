import { Video } from "lucide-react";
import { PageHeader } from "@/components/ui/misc";
import { MeetView } from "@/components/meet/MeetView";
import { useTenantId } from "@/lib/session";

/** /<company>/meet: meetings for everyone in the company. */
export function MeetPage() {
  const tid = useTenantId();
  return (
    <div className="mx-auto max-w-[1100px] px-6 py-8">
      <PageHeader title={<span className="inline-flex items-center gap-2"><Video className="h-5 w-5" />Meet</span>} description="Video meetings with colleagues and guests: start one now, schedule, or join with a code." />
      <MeetView tid={tid} />
    </div>
  );
}

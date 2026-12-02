import { Link } from "react-router-dom";
import { Compass } from "lucide-react";
import { EmptyState } from "@/components/ui/misc";
import { Button } from "@/components/ui/button";

export function NotFoundPage() {
  return (
    <EmptyState
      className="mt-20"
      icon={<Compass />}
      title="This page does not exist"
      description="It may have moved, or you may not have access to it."
      action={<Link to="/"><Button variant="secondary">Go to your home page</Button></Link>}
    />
  );
}

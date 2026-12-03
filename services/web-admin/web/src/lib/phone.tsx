import { createContext, useContext, type ReactNode } from "react";
import { useSoftphone, type Softphone } from "@/lib/softphone";
import type { Me } from "@/lib/types";

/**
 * One browser phone for the whole console. It registers only for a user linked to an
 * extension, and only inside that user's own tenant, so calls ring on any page.
 */
const PhoneContext = createContext<{ phone: Softphone | null; reason: "no_tenant" | "no_extension" | null }>({ phone: null, reason: "no_tenant" });

export function PhoneProvider({ me, tid, children }: { me: Me; tid: string | undefined; children: ReactNode }) {
  const own = !!tid && me.user.tenant_id === tid;
  const available = own && !!me.user.extension;
  const phone = useSoftphone(tid ?? "", available);
  return (
    <PhoneContext.Provider value={{ phone: available ? phone : null, reason: available ? null : own ? "no_extension" : "no_tenant" }}>
      {children}
    </PhoneContext.Provider>
  );
}

export const usePhone = () => useContext(PhoneContext);

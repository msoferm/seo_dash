import { useQuery } from "@tanstack/react-query";
import * as api from "./api";
import { CLIENT_NAV_BY_KEY } from "./navItems";

/** The tab's name as it appears in the menu (follows renames made in the menu editor). */
export function useTabLabel(cid?: number): (key: string) => string {
  const { data: cfg } = useQuery({ queryKey: ["nav-config", cid ? String(cid) : undefined], queryFn: () => api.getNavConfig(cid) });
  return (key: string) => {
    const e = (cfg || []).find((x: any) => x.t === "i" && x.key === key) as any;
    return (e?.label && String(e.label).trim()) || CLIENT_NAV_BY_KEY[key]?.label || key;
  };
}

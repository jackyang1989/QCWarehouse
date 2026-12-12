import type { Metadata } from "next";
import { ActivateStaff } from "./activate";

export const metadata: Metadata = {
  title: "Staff activation · 员工账号激活",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function Page({ searchParams }: { searchParams: Promise<{ locale?: string }> }) {
  return <ActivateStaff english={(await searchParams).locale === "en-US"} />;
}

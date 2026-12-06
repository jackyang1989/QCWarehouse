import type { Metadata } from "next";
import { PublicStoragePolicyPage } from "../public-storage-policy";

export const metadata: Metadata = {
  title: "Ordinary Storage Policy & 15-Day Free Custody | QC Warehouse",
  description: "15-calendar-day post-report free custody policy, platform delay pauses, and mutually exclusive overdue rates.",
};

export default function Page() {
  return <PublicStoragePolicyPage initialLocale="en-US" path="/storage" />;
}

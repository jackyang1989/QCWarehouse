import type { Metadata } from "next";
import { ReportPublicFrame } from "../../../report-public-frame";
import { notFound } from "next/navigation";
import { ReportVerifyClient } from "../../../report-verify-client";

export const metadata: Metadata = {
  title: "Verify inspection report",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function Page({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  let decoded: string;
  try {
    decoded = decodeURIComponent(code);
  } catch {
    notFound();
  }
  return <ReportPublicFrame><ReportVerifyClient key={decoded} reportCode={decoded} /></ReportPublicFrame>;
}

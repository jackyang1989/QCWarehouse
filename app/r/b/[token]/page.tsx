import type { Metadata } from "next";
import { ReportPublicFrame } from "../../../report-public-frame";
import { notFound } from "next/navigation";
import { SharedBusinessReport } from "../../../report-sharing";

export const metadata: Metadata = {
  title: "Shared inspection report",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(token)) notFound();
  return <ReportPublicFrame><SharedBusinessReport token={token} /></ReportPublicFrame>;
}

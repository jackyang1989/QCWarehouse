import type { Metadata } from "next";
import { PublicStoragePolicyPage } from "../../public-storage-policy";

export const metadata: Metadata = {
  title: "普通仓储 15 天免费期与超期费率说明 | QC Warehouse",
  description: "正式报告可访问后 15 自然日免费保管、平台等待暂停及按件/箱/实测体积互斥计费政策。",
};

export default function Page() {
  return <PublicStoragePolicyPage initialLocale="zh-CN" path="/zh/storage" />;
}

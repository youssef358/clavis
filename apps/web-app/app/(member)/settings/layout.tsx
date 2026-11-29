import { SettingsNav } from "@/components/dashboard/settings-nav";

/**
 * The settings of the member's Organization: its sections beside the page, above it on a narrow
 * screen. It reads nothing: Next renders a layout and its page concurrently, so the page checks
 * the member.
 */
export default function SettingsLayout({ children }: LayoutProps<"/settings">) {
  return (
    <div className="grid gap-6 md:grid-cols-[12rem_minmax(0,1fr)] md:gap-10">
      <SettingsNav />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

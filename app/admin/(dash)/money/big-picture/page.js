import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireStaffManager, getActor } from "@/lib/auth.js";
import { MONTH_RE, bigPicture, bigPicturePrefs, listAccounts, monthLabel, saveBigPicturePrefs, savePersonal, thisMonth } from "@/lib/money.js";
import { shiftDate } from "@/lib/constants.js";
import PageHeader from "@/components/admin/ui/PageHeader.js";
import Button from "@/components/admin/ui/Button.js";
import PrintButton from "@/components/admin/ui/PrintButton.js";
import BigPicture from "@/components/admin/money/BigPicture.js";

export const metadata = { title: "Big picture" };
export const dynamic = "force-dynamic";

const PATH = "/admin/money/big-picture";
const addMonths = (m, n) => shiftDate(`${m}-01`, { months: n }).slice(0, 7);

async function savePersonalAction(formData) {
  "use server";
  await requireStaffManager();
  const { actorName } = await getActor();
  const n = String(formData.get("n") || "");
  const months = String(formData.get("months") || "").split(",").filter((m) => MONTH_RE.test(m));
  const to = (toast, toastType = "success") => redirect(`${PATH}?${new URLSearchParams({ ...(n ? { n } : {}), toast, toastType })}`);
  try {
    for (const m of months) savePersonal(m, { amount: formData.get(`personal_${m}`), note: formData.get(`note_${m}`), by: actorName });
  } catch (err) {
    to(err.message, "error");
  }
  revalidatePath(PATH);
  to("Saved what was paid personally.");
}

/** Remember the account-share slider and which bills are paid personally (no redirect: it saves as they change). */
async function savePrefsAction(prefs) {
  "use server";
  await requireStaffManager();
  saveBigPicturePrefs(prefs || {});
}

export default async function BigPicturePage({ searchParams }) {
  await requireStaffManager();
  // The last N full months (this month is still going, so it'd look small).
  const n = [3, 4, 6, 12].includes(Number(searchParams?.n)) ? Number(searchParams.n) : 3;
  const last = addMonths(thisMonth(), -1);
  const months = Array.from({ length: n }, (_, i) => addMonths(last, i - (n - 1)));
  const rows = await bigPicture(months);
  const prefs = bigPicturePrefs();
  const bills = listAccounts({ activeOnly: true }).map((a) => ({ id: a.id, name: a.name }));

  return (
    <div>
      <PageHeader
        title="Big picture"
        subtitle={`An average month from ${monthLabel(months[0])} to ${monthLabel(last)}, a year at that pace, and what would change it. Trying numbers here never changes the books.`}
        actions={
          <div className="flex flex-wrap gap-2 print:hidden">
            {[3, 4, 6, 12].map((k) => (
              <Button key={k} href={`${PATH}?n=${k}`} size="sm" variant={k === n ? "primary" : "ghost"}>
                {k} months
              </Button>
            ))}
            <PrintButton size="sm" variant="subtle" />
            <Button href="/admin/money" size="sm" variant="subtle">
              Money
            </Button>
          </div>
        }
      />
      <BigPicture rows={rows} n={n} saveAction={savePersonalAction} prefs={prefs} bills={bills} savePrefsAction={savePrefsAction} />
    </div>
  );
}

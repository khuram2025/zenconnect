/** Loads the reader's language first: some screens build their menus and tables of labels as they load. */
import { startLocale } from "@/i18n";
import "@/i18n/rtl.css";

void startLocale().then(() => import("./main"));

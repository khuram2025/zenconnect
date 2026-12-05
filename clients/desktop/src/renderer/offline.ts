import { $, desktop } from "./common";

const q = new URLSearchParams(location.search);
$("reason").textContent = q.get("reason") ?? "";
$("server").textContent = q.get("server") ?? "";
$("retry").addEventListener("click", () => void desktop.invoke("zc:ui:retry"));
$("change").addEventListener("click", () => void desktop.invoke("zc:ui:change-server"));

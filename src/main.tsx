import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Root from "./Root";
import { PayPage } from "./pay/PayPage";
import { ChoosePage } from "./choose/ChoosePage";
import { capturePnrLink, captureVoiceLink } from "./lib/voiceLink";
import "./styles.css";

// "?voice=<id>" from a link in Sunny's email: remembered before sign-in, opened in the Agent tab.
captureVoiceLink();
// "?pnr=<PNR>" from Sunny's payment emails: opens that booking on Sabre payments.
capturePnrLink();

const payToken = /^\/pay\/([A-Za-z0-9_-]{24,64})\/?$/.exec(window.location.pathname)?.[1];
const chooseToken = /^\/choose\/([A-Za-z0-9_-]{24,64})\/?$/.exec(window.location.pathname)?.[1];

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* /pay/<token> (payment) and /choose/<token> (choose a flight) are the customer's public pages, no sign-in. Everything else needs sign-in. */}
    {payToken ? <PayPage token={payToken} /> : chooseToken ? <ChoosePage token={chooseToken} /> : <Root />}
  </StrictMode>,
);

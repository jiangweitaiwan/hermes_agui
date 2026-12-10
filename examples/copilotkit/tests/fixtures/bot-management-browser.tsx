import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BotManagement, type BotItem } from "../../frontend/BotManagement";
function Acceptance() {
  const [bots, setBots] = useState<BotItem[]>([]);
  return <BotManagement bots={bots} onBots={setBots} onOpen={() => {}} />;
}
createRoot(document.getElementById("root")!).render(<Acceptance />);

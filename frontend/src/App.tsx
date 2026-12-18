import { BrowserRouter, Route, Routes } from "react-router-dom";
import Home from "./pages/Home";
import Login from "./pages/Login";
import Register from "./pages/Register";
import CheckStatus from "./pages/CheckStatus";
import Account from "./pages/Account";
import Chat from "./pages/Chat";
import Admin from "./pages/Admin";
import OAuthFinish from "./pages/OAuthFinish";

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="/check-status" element={<CheckStatus />} />
        <Route path="/account" element={<Account />} />
        <Route path="/chat" element={<Chat />} />
        <Route path="/admin" element={<Admin />} />
        <Route path="/oauth/finish" element={<OAuthFinish />} />
        <Route path="*" element={<Home />} />
      </Routes>
    </BrowserRouter>
  );
}

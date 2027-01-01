import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { request, type Account } from "./api";
const Context = createContext<{
  account?: Account;
  error: string;
  refresh: () => Promise<Account | undefined>;
}>({ error: "", refresh: async () => undefined });
export const useSession = () => useContext(Context);
export function Session({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account>();
  const [error, setError] = useState("");
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const n = ++seq.current;
    try {
      const a = await request<Account>("account");
      if (seq.current === n) {
        setAccount(a);
        setError("");
        return a;
      }
    } catch (e) {
      if (seq.current === n) {
        setAccount(undefined);
        setError((e as Error).message);
      }
    }
  }, []);
  useEffect(() => {
    const timer = setTimeout(refresh, 0);
    return () => clearTimeout(timer);
  }, [refresh]);
  return (
    <Context.Provider value={{ account, error, refresh }}>
      {children}
    </Context.Provider>
  );
}

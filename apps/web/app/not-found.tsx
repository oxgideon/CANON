import Link from "next/link";
export default function NotFound() {
  return <div className="wrap page"><div className="head"><div><h1>Page not found</h1><p>There is nothing at this address. <Link className="link" href="/">Go to the dashboard</Link>.</p></div></div></div>;
}

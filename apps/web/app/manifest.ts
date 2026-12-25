import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "KYRO", short_name: "KYRO", description: "Signed data for AI agents.", start_url: "/", display: "browser", background_color: "#101A12", theme_color: "#101A12",
    icons: [192, 512].map((size) => ({ src: `/brand/kyro-app-icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png" })),
  };
}

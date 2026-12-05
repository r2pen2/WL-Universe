import { createTheme } from "@nextui-org/react";

/** NextUI theme (used by web-legos' edit controls and auth buttons) in the site's palette. */
export const nextUiTheme = createTheme({
  type: "light",
  theme: {
    colors: {
      primaryLight: "#EDEBE9",
      primaryLightHover: "#DCD9D6",
      primaryLightActive: "#DCD9D6",
      primaryLightContrast: "#141414",
      primary: "#141414",
      primaryBorder: "#141414",
      primaryBorderHover: "#000000",
      primarySolidHover: "#333333",
      primarySolidContrast: "#FFFFFF",
      primaryShadow: "#141414",
    },
    fonts: {
      sans: "'Wix Madefor Text', Helvetica, Arial, sans-serif",
    },
  },
});

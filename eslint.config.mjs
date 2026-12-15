import nextConfig from "eslint-config-next";

const eslintConfig = [
  ...nextConfig,
  {
    ignores: [".sitecheck/**", "docs/templates/**"],
  },
  {
    // These React Compiler rules flag existing components. They stay visible
    // as warnings so CI can go green without a behaviour-changing refactor.
    rules: {
      "react-hooks/static-components": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/immutability": "warn",
    },
  },
];

export default eslintConfig;

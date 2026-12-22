module.exports = { plugins: [require("tailwindcss")({ config: __dirname + "/tailwind.config.cjs" }), require("./logical-css.cjs")(), require("autoprefixer")()] };

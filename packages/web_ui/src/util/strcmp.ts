/** Compare strings for display, ignoring case and with numbers in them ordered by value */
export default new Intl.Collator(undefined, { numeric: true, sensitivity: "base" }).compare;

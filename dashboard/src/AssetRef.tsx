import type { Asset } from "@warden/contracts";
import { assetLabel } from "./findings.ts";
import { productHref } from "./products.ts";

/**
 * A Finding's Asset by name, in the Findings table and the detail card (#210): a Product's name (`productName`, null
 * for an Asset that isn't one of the Team's Products) is a link to its entry on the Products page; a Device's name
 * (`deviceName`, #897) is text, "a Device" when the page can't name it, never its UUID; otherwise the Asset's ref, as
 * text. A click on the link is the link's alone: it doesn't also select the table row it sits in.
 */
export function AssetRef({
  asset,
  productName,
  deviceName,
}: {
  asset: Asset;
  productName: string | null;
  deviceName: string | null;
}) {
  if (productName === null) {
    return <span className="asset-ref">{assetLabel(asset, null, deviceName)}</span>;
  }
  return (
    <a
      className="asset-ref asset-link"
      href={productHref(asset.ref)}
      onClick={(event) => event.stopPropagation()}
    >
      {productName}
    </a>
  );
}

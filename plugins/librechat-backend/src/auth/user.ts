import {HttpAuthService} from "@backstage/backend-plugin-api";
import {Request, Response} from "express";

/** @internal */
export type OidcUserResolver = (
  req: Request,
  res: Response,
) => Promise<string | undefined>;

/** @internal */
export function createOidcUserResolver(
  httpAuth: HttpAuthService,
  excludedUserEntityRefs: readonly string[],
): OidcUserResolver {
  return async (req, res) => {
    const {principal} = await httpAuth.credentials(req, {allow: ["user"]});
    if (excludedUserEntityRefs.includes(principal.userEntityRef)) {
      res.status(403).json({
        error: "LibreChat sign-in requires an individual Backstage account.",
      });
      return undefined;
    }
    return principal.userEntityRef;
  };
}

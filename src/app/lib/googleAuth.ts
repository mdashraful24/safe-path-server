import { OAuth2Client } from "google-auth-library";
import config from "../config";

export const isGoogleAuthConfigured = Boolean(config.google_client_id);

const googleClient = new OAuth2Client({
	client_id: config.google_client_id,
});

export const createUserGoogleClient = (accessToken: string) => {
	const client = new OAuth2Client({
		client_id: config.google_client_id,
	});

	client.setCredentials({ access_token: accessToken });

	return client;
};

export { googleClient };

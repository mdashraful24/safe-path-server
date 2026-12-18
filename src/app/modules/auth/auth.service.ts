import { randomInt } from "node:crypto";
import httpStatus from "http-status";
import { Prisma } from "../../../../generated/prisma/client";
import {
	AccountLifecycleEventType,
	AuthProvider,
	Role,
	UserStatus,
} from "../../../../generated/prisma/enums";
import config from "../../config";
import { googleClient, isGoogleAuthConfigured } from "../../lib/googleAuth";
import { prisma } from "../../lib/prisma";
import { redisClient } from "../../lib/redis";
import logger from "../../logger";
import { AppError } from "../../utils/AppError";
import {
	canSelfRestore,
	isAccountActive,
	isAccountUnavailable,
} from "../../utils/accountLifecycle";
import {
	sendAccountRestoredEmail,
	sendAccountRestoreOtpEmail,
	sendGoogleSignInLinkedEmail,
	sendPasswordChangedEmail,
	sendPasswordResetOtpEmail,
	sendRegistrationOtpEmail,
	sendWelcomeEmail,
} from "../../utils/email";
import { jwtUtils } from "../../utils/jwt";
import { hashPassword, verifyPassword } from "../../utils/password";
import type {
	IForgotPasswordPayload,
	IGoogleLoginPayload,
	ILoginPayload,
	IRegisterPayload,
	IResendRegistrationOtpPayload,
	IResetPasswordPayload,
	IRestoreAccountRequestPayload,
	IVerifyAccountRestorePayload,
	IVerifyEmailPayload,
} from "./auth.interface";

const OTP_EXPIRATION_IN_SECONDS =
	Number(config.otp_expires_in_seconds) || 2 * 60;
const REGISTRATION_SESSION_EXPIRATION_IN_SECONDS =
	Number(config.registration_session_expires_in_seconds) || 5 * 60;

type PendingRegistration = {
	name: string;
	email: string;
	passwordHash: string;
};

type TokenUser = {
	id: string;
	name: string;
	email: string;
	role: Role;
	tokenVersion: number;
};

const createTokens = (user: TokenUser) => {
	const payload = {
		userId: user.id,
		name: user.name,
		email: user.email,
		role: user.role,
		tv: user.tokenVersion,
	};

	return {
		accessToken: jwtUtils.createToken(
			payload,
			config.jwt_access_secret,
			config.jwt_access_expires_in,
		),
		refreshToken: jwtUtils.createToken(
			payload,
			config.jwt_refresh_secret,
			config.jwt_refresh_expires_in,
		),
	};
};

type SignInUser = {
	status: UserStatus;
	isDeleted: boolean;
	emailVerified: boolean;
};

const assertUserCanUseGoogleSignIn = (user: { role: Role }) => {
	if (user.role !== Role.USER) {
		throw new AppError(
			httpStatus.FORBIDDEN,
			"Google sign-in is only available for user accounts.",
		);
	}
};

const assertUserCanSignIn = (user: SignInUser) => {
	if (isAccountUnavailable(user)) {
		throw new AppError(httpStatus.FORBIDDEN, "User is deleted.");
	}

	if (user.status === UserStatus.PENDING_DELETION) {
		throw new AppError(
			httpStatus.FORBIDDEN,
			"Your account deletion request is pending administrator approval.",
		);
	}

	if (user.status === UserStatus.BLOCKED) {
		throw new AppError(httpStatus.FORBIDDEN, "User is blocked.");
	}

	if (!user.emailVerified) {
		throw new AppError(
			httpStatus.FORBIDDEN,
			"Please verify your email address before logging in.",
		);
	}
};

const register = async (payload: IRegisterPayload) => {
	const name = payload.name.trim();
	const email = payload.email.trim().toLowerCase();

	const isUserExists = await prisma.user.findUnique({ where: { email } });

	if (isUserExists) {
		throw new AppError(
			httpStatus.CONFLICT,
			"User with this email already exists.",
		);
	}

	const passwordHash = await hashPassword(payload.password);
	const otp = randomInt(100000, 1000000).toString();

	const otpKey = `registration-otp:${email}`;
	const registrationKey = `registration-data:${email}`;

	await redisClient.set(otpKey, otp, {
		expiration: { type: "EX", value: OTP_EXPIRATION_IN_SECONDS },
	});

	await redisClient.set(
		registrationKey,
		JSON.stringify({ name, email, passwordHash }),
		{
			expiration: {
				type: "EX",
				value: REGISTRATION_SESSION_EXPIRATION_IN_SECONDS,
			},
		},
	);

	await sendRegistrationOtpEmail({
		to: email,
		name,
		otp,
		expiresInMinutes: OTP_EXPIRATION_IN_SECONDS / 60,
	});

	return {
		expiresIn: OTP_EXPIRATION_IN_SECONDS,
		expiresAt: new Date(
			Date.now() + OTP_EXPIRATION_IN_SECONDS * 1000,
		).toISOString(),
		sessionExpiresIn: REGISTRATION_SESSION_EXPIRATION_IN_SECONDS,
	};
};

const resendRegistrationOtp = async (
	payload: IResendRegistrationOtpPayload,
) => {
	const email = payload.email.trim().toLowerCase();

	const isUserExists = await prisma.user.findUnique({ where: { email } });

	if (isUserExists) {
		throw new AppError(
			httpStatus.CONFLICT,
			"User with this email already exists.",
		);
	}

	const registrationKey = `registration-data:${email}`;
	const redisUserData = await redisClient.get(registrationKey);

	if (!redisUserData) {
		throw new AppError(
			httpStatus.BAD_REQUEST,
			"Registration session has expired. Please register again.",
		);
	}

	const userData = JSON.parse(redisUserData) as PendingRegistration;
	const otp = randomInt(100000, 1000000).toString();
	const otpKey = `registration-otp:${email}`;

	await redisClient.set(otpKey, otp, {
		expiration: { type: "EX", value: OTP_EXPIRATION_IN_SECONDS },
	});

	await redisClient.expire(
		registrationKey,
		REGISTRATION_SESSION_EXPIRATION_IN_SECONDS,
	);

	await sendRegistrationOtpEmail({
		to: userData.email,
		name: userData.name,
		otp,
		expiresInMinutes: OTP_EXPIRATION_IN_SECONDS / 60,
	});

	return {
		expiresIn: OTP_EXPIRATION_IN_SECONDS,
		expiresAt: new Date(
			Date.now() + OTP_EXPIRATION_IN_SECONDS * 1000,
		).toISOString(),
		sessionExpiresIn: REGISTRATION_SESSION_EXPIRATION_IN_SECONDS,
	};
};

const verifyEmail = async (payload: IVerifyEmailPayload) => {
	const email = payload.email.trim().toLowerCase();
	const otp = payload.otp.trim();

	const isUserExists = await prisma.user.findUnique({ where: { email } });

	if (isUserExists?.emailVerified) {
		throw new AppError(httpStatus.BAD_REQUEST, "Email is already verified.");
	}

	if (isUserExists) {
		throw new AppError(
			httpStatus.CONFLICT,
			"User with this email already exists.",
		);
	}

	const otpKey = `registration-otp:${email}`;
	const redisOtp = await redisClient.get(otpKey);

	if (!redisOtp) {
		throw new AppError(httpStatus.BAD_REQUEST, "OTP is expired or invalid.");
	}

	if (redisOtp !== otp) {
		throw new AppError(httpStatus.BAD_REQUEST, "OTP is not valid.");
	}

	await redisClient.del(otpKey);

	const registrationKey = `registration-data:${email}`;
	const redisUserData = await redisClient.get(registrationKey);

	if (!redisUserData) {
		throw new AppError(httpStatus.BAD_REQUEST, "Registration data is missing.");
	}

	const userData = JSON.parse(redisUserData) as PendingRegistration;

	const user = await prisma.user.create({
		data: {
			name: userData.name,
			email: userData.email,
			passwordHash: userData.passwordHash,
			role: Role.USER,
			emailVerified: true,
			emailVerifiedAt: new Date(),
		},
		omit: { passwordHash: true },
	});

	await redisClient.del(registrationKey);

	await sendWelcomeEmail({ to: user.email, name: user.name });

	return {
		user,
		...createTokens(user),
	};
};

const login = async (payload: ILoginPayload) => {
	const email = payload.email.trim().toLowerCase();
	const user = await prisma.user.findUnique({ where: { email } });

	if (!user) {
		throw new AppError(httpStatus.UNAUTHORIZED, "Invalid email or password.");
	}

	assertUserCanSignIn(user);

	if (!user.passwordHash) {
		throw new AppError(
			httpStatus.BAD_REQUEST,
			"This account uses Google sign-in. Please continue with Google.",
		);
	}

	const isPasswordMatched = await verifyPassword(
		payload.password,
		user.passwordHash,
	);

	if (!isPasswordMatched) {
		throw new AppError(httpStatus.UNAUTHORIZED, "Invalid email or password.");
	}

	return createTokens(user);
};

const googleLogin = async (payload: IGoogleLoginPayload) => {
	if (!isGoogleAuthConfigured) {
		throw new AppError(
			httpStatus.SERVICE_UNAVAILABLE,
			"Google sign-in is not configured.",
		);
	}

	let tokenInfo: Awaited<ReturnType<typeof googleClient.getTokenInfo>>;
	let profile: {
		sub?: string;
		email?: string;
		email_verified?: boolean;
		name?: string;
	};

	try {
		tokenInfo = await googleClient.getTokenInfo(payload.accessToken);
	} catch {
		logger.warn("Google access token verification failed.");

		throw new AppError(
			httpStatus.UNAUTHORIZED,
			"Invalid or expired Google access token.",
		);
	}

	if (tokenInfo.aud !== config.google_client_id) {
		throw new AppError(
			httpStatus.UNAUTHORIZED,
			"Google access token was issued for a different client.",
		);
	}

	try {
		profile = (
			await googleClient.request<{
				sub?: string;
				email?: string;
				email_verified?: boolean;
				name?: string;
			}>({
				url: "https://openidconnect.googleapis.com/v1/userinfo",
				headers: { Authorization: `Bearer ${payload.accessToken}` },
			})
		).data;
	} catch {
		logger.warn("Google user profile request failed.");

		throw new AppError(
			httpStatus.UNAUTHORIZED,
			"Unable to retrieve Google account information.",
		);
	}

	const googleId = profile.sub || tokenInfo.user_id || tokenInfo.sub;
	const email = profile.email?.trim().toLowerCase();
	const emailVerified = profile.email_verified;

	if (!googleId || !email) {
		throw new AppError(
			httpStatus.UNAUTHORIZED,
			"Google account information is incomplete.",
		);
	}

	if (emailVerified !== true) {
		throw new AppError(
			httpStatus.UNAUTHORIZED,
			"Google email address is not verified.",
		);
	}

	const name = profile.name?.trim() || email.split("@")[0] || "SafePath User";

	let user = await prisma.user.findUnique({ where: { googleId } });

	if (user) {
		assertUserCanUseGoogleSignIn(user);
		assertUserCanSignIn(user);

		user = await prisma.user.update({
			where: { id: user.id },
			data: { lastLoginAt: new Date() },
		});

		return createTokens(user);
	}

	const existingUser = await prisma.user.findUnique({ where: { email } });

	if (existingUser) {
		assertUserCanUseGoogleSignIn(existingUser);

		if (existingUser.googleId && existingUser.googleId !== googleId) {
			throw new AppError(
				httpStatus.CONFLICT,
				"This email is already linked to a different Google account.",
			);
		}

		assertUserCanSignIn(existingUser);

		user = await prisma.user.update({
			where: { id: existingUser.id },
			data: {
				googleId,
				lastLoginAt: new Date(),
			},
		});

		try {
			await sendGoogleSignInLinkedEmail({
				to: user.email,
				name: user.name,
			});
		} catch (error) {
			logger.error("Failed to send Google sign-in linked email:", error);
		}

		return createTokens(user);
	}

	try {
		const createdUser = await prisma.user.create({
			data: {
				name,
				email,
				role: Role.USER,
				passwordHash: null,
				googleId,
				authProvider: AuthProvider.GOOGLE,
				emailVerified: true,
				emailVerifiedAt: new Date(),
				lastLoginAt: new Date(),
			},
		});

		try {
			await sendWelcomeEmail({
				to: createdUser.email,
				name: createdUser.name,
			});
		} catch (error) {
			logger.error("Failed to send Google welcome email:", error);
		}

		return createTokens(createdUser);
	} catch (error) {
		if (
			!(error instanceof Prisma.PrismaClientKnownRequestError) ||
			error.code !== "P2002"
		) {
			throw error;
		}

		const racedUser =
			(await prisma.user.findUnique({ where: { googleId } })) ??
			(await prisma.user.findUnique({ where: { email } }));

		if (!racedUser) {
			throw error;
		}

		assertUserCanUseGoogleSignIn(racedUser);

		if (racedUser.googleId && racedUser.googleId !== googleId) {
			throw new AppError(
				httpStatus.CONFLICT,
				"This email is already linked to a different Google account.",
			);
		}

		assertUserCanSignIn(racedUser);

		if (racedUser.googleId === googleId) {
			return createTokens(racedUser);
		}

		const linkedUser = await prisma.user.update({
			where: { id: racedUser.id },
			data: {
				googleId,
				lastLoginAt: new Date(),
			},
		});

		return createTokens(linkedUser);
	}
};

const getMe = async (userId: string) => {
	const user = await prisma.user.findUnique({
		where: { id: userId },
		omit: { passwordHash: true },
	});

	if (!user || isAccountUnavailable(user)) {
		throw new AppError(httpStatus.NOT_FOUND, "User not found.");
	}

	return user;
};

const getSession = async (accessToken: string | null) => {
	if (!accessToken) return null;

	const verified = jwtUtils.verifyToken(accessToken, config.jwt_access_secret);

	if (!verified.success || !verified.data) return null;

	const { userId } = verified.data as { userId: string };
	const user = await prisma.user.findUnique({
		where: { id: userId },
		omit: { passwordHash: true },
	});

	return user && !isAccountUnavailable(user) ? user : null;
};

const refresh = async (token: string | null) => {
	if (!token) {
		throw new AppError(httpStatus.UNAUTHORIZED, "Refresh token is missing.");
	}

	const verified = jwtUtils.verifyToken(token, config.jwt_refresh_secret);

	if (!verified.success || !verified.data) {
		throw new AppError(
			httpStatus.UNAUTHORIZED,
			"Invalid or expired refresh token.",
		);
	}

	const data = verified.data as { userId: string };
	const user = await prisma.user.findUnique({
		where: { id: data.userId },
	});

	if (!user || !isAccountActive(user)) {
		throw new AppError(
			httpStatus.UNAUTHORIZED,
			"User is inactive or not found.",
		);
	}

	return createTokens(user);
};

const forgotPassword = async (payload: IForgotPasswordPayload) => {
	const email = payload.email.trim().toLowerCase();
	const user = await prisma.user.findUnique({ where: { email } });

	if (
		user &&
		isAccountActive(user) &&
		user.emailVerified &&
		user.role !== Role.ADMIN &&
		user.passwordHash
	) {
		const otp = randomInt(100000, 1000000).toString();
		const key = `forgot-password:${email}`;

		await redisClient.set(key, otp, {
			expiration: { type: "EX", value: OTP_EXPIRATION_IN_SECONDS },
		});

		await sendPasswordResetOtpEmail({
			to: user.email,
			name: user.name,
			otp,
			expiresInMinutes: OTP_EXPIRATION_IN_SECONDS / 60,
		});
	}

	return {
		expiresIn: OTP_EXPIRATION_IN_SECONDS,
		expiresAt: new Date(
			Date.now() + OTP_EXPIRATION_IN_SECONDS * 1000,
		).toISOString(),
	};
};

const resetPassword = async (payload: IResetPasswordPayload) => {
	const email = payload.email.trim().toLowerCase();
	const otp = payload.otp.trim();

	const key = `forgot-password:${email}`;
	const redisOtp = await redisClient.get(key);

	if (!redisOtp || redisOtp !== otp) {
		throw new AppError(httpStatus.BAD_REQUEST, "OTP is expired or invalid.");
	}

	const user = await prisma.user.findUnique({ where: { email } });

	if (
		!user ||
		!isAccountActive(user) ||
		user.role === Role.ADMIN ||
		!user.passwordHash
	) {
		throw new AppError(httpStatus.BAD_REQUEST, "OTP is expired or invalid.");
	}

	const passwordHash = await hashPassword(payload.newPassword);

	await prisma.user.update({
		where: { id: user.id },
		data: { passwordHash },
	});

	await redisClient.del(key);

	await sendPasswordChangedEmail({ to: user.email, name: user.name });
};

const requestAccountRestore = async (
	payload: IRestoreAccountRequestPayload,
) => {
	const email = payload.email.trim().toLowerCase();

	const user = await prisma.user.findUnique({
		where: { email },
		select: {
			id: true,
			name: true,
			email: true,
			status: true,
			isDeleted: true,
			deletedAt: true,
			restoreDeadline: true,
			purgeAfter: true,
			emailVerified: true,
		},
	});

	if (user && user.emailVerified && canSelfRestore(user)) {
		const otp = randomInt(100000, 1000000).toString();
		const key = `account-restore-otp:${email}`;

		await redisClient.set(key, otp, {
			expiration: { type: "EX", value: OTP_EXPIRATION_IN_SECONDS },
		});

		try {
			await sendAccountRestoreOtpEmail({
				to: user.email,
				name: user.name,
				otp,
				expiresInMinutes: OTP_EXPIRATION_IN_SECONDS / 60,
			});
		} catch (error) {
			logger.error("Failed to send account restore OTP email:", error);
		}

		await prisma.accountLifecycleEvent.create({
			data: {
				userId: user.id,
				type: AccountLifecycleEventType.RESTORE_REQUESTED,
				metadata: { method: "SELF" },
			},
		});
	}

	return {
		expiresIn: OTP_EXPIRATION_IN_SECONDS,
		expiresAt: new Date(
			Date.now() + OTP_EXPIRATION_IN_SECONDS * 1000,
		).toISOString(),
	};
};

const verifyAccountRestore = async (payload: IVerifyAccountRestorePayload) => {
	const email = payload.email.trim().toLowerCase();
	const otp = payload.otp.trim();

	const key = `account-restore-otp:${email}`;
	const redisOtp = await redisClient.get(key);

	if (!redisOtp || redisOtp !== otp) {
		throw new AppError(httpStatus.BAD_REQUEST, "OTP is expired or invalid.");
	}

	const user = await prisma.user.findUnique({
		where: { email },
		select: {
			id: true,
			status: true,
			isDeleted: true,
			deletedAt: true,
			restoreDeadline: true,
			purgeAfter: true,
			emailVerified: true,
		},
	});

	if (!user || !user.emailVerified || !canSelfRestore(user)) {
		throw new AppError(httpStatus.BAD_REQUEST, "OTP is expired or invalid.");
	}

	const restoredAt = new Date();

	const restoredUser = await prisma.$transaction(async (tx) => {
		const updated = await tx.user.updateMany({
			where: { id: user.id, status: UserStatus.DELETED },
			data: {
				status: UserStatus.ACTIVE,
				isDeleted: false,
				deletedAt: null,
				deletionRequestedAt: null,
				deletionRequestReason: null,
				deletionRejectionReason: null,
				deletionRejectedAt: null,
				deletionApprovedAt: null,
				restoreDeadline: null,
				purgeAfter: null,
				purgedAt: null,
				restoredAt,
				tokenVersion: { increment: 1 },
			},
		});

		if (updated.count !== 1) {
			throw new AppError(httpStatus.BAD_REQUEST, "OTP is expired or invalid.");
		}

		await tx.session.deleteMany({ where: { userId: user.id } });

		await tx.accountLifecycleEvent.create({
			data: {
				userId: user.id,
				type: AccountLifecycleEventType.RESTORED,
				metadata: { method: "SELF" },
			},
		});

		return tx.user.findUniqueOrThrow({
			where: { id: user.id },
			omit: { passwordHash: true },
		});
	});

	await redisClient.del(key);

	try {
		await sendAccountRestoredEmail({
			to: restoredUser.email,
			name: restoredUser.name,
		});
	} catch (error) {
		logger.error("Failed to send account restored email:", error);
	}

	return {
		user: restoredUser,
		...createTokens(restoredUser),
	};
};

export const AuthService = {
	register,
	resendRegistrationOtp,
	verifyEmail,
	login,
	googleLogin,
	getMe,
	getSession,
	refresh,
	forgotPassword,
	resendForgotPasswordOtp: forgotPassword,
	resetPassword,
	requestAccountRestore,
	verifyAccountRestore,
};

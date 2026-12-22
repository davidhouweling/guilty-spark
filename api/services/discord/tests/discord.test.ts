import type { Mock, MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { verifyKey } from "discord-interactions";
import type {
  APIApplicationCommandInteraction,
  APIChannel,
  APIEmbed,
  APIGuild,
  APIGuildMember,
  APIInteraction,
  APIMessage,
  APIMessageTopLevelComponent,
} from "discord-api-types/v10";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ButtonStyle,
  ChannelType,
  ComponentType,
  EmbedType,
  InteractionType,
  Locale,
  PermissionFlagsBits,
  MessageSearchAuthorType,
  MessageSearchSortMode,
} from "discord-api-types/v10";
import { Preconditions } from "@guilty-spark/shared/base/preconditions";
import { EmbedColors } from "../../../embeds/colors";
import { DiscordService } from "../discord";
import { aFakeEnvWith } from "../../../base/fakes/env.fake";
import { EndUserError, EndUserErrorType } from "../../../base/end-user-error";
import {
  apiMessage,
  channelMessages,
  guild,
  pingInteraction,
  fakeButtonClickInteraction,
  modalSubmitInteraction,
  fakeBaseAPIApplicationCommandInteraction,
  aGuildMemberWith,
} from "../fakes/data";
import { JsonResponse } from "../json-response";
import { aTestCommandWith } from "../../../commands/base/fakes/test-command.fake";
import { AssociationReason } from "../../database/types/discord_associations";
import { aFakeDiscordAssociationsRow } from "../../database/fakes/database.fake";
import type { LogService } from "../../log/types";
import { aFakeLogServiceWith } from "../../log/fakes/log.fake";

const applicationCommandInteractionStatsMatch: APIApplicationCommandInteraction = {
  ...fakeBaseAPIApplicationCommandInteraction,
  type: InteractionType.ApplicationCommand,
  guild: {
    features: [],
    id: "1238795949266964560",
    locale: Locale.EnglishUS,
  },
  guild_id: "1238795949266964560",
  data: {
    id: "1300004385459408960",
    name: "stats",
    options: [
      {
        name: "match",
        options: [
          {
            name: "id",
            type: ApplicationCommandOptionType.String,
            value: "d81554d7-ddfe-44da-a6cb-000000000ctf",
          },
        ],
        type: ApplicationCommandOptionType.Subcommand,
      },
    ],
    type: ApplicationCommandType.ChatInput,
  },
};

describe("DiscordService", () => {
  let env: Env;
  let logService: LogService;
  let mockFetch: Mock<typeof fetch>;
  let mockVerifyKey: Mock<typeof verifyKey>;
  let discordService: DiscordService;

  beforeEach(() => {
    env = aFakeEnvWith();
    logService = aFakeLogServiceWith();
    mockFetch = vi.fn<typeof fetch>().mockImplementation(async (path) => {
      if (typeof path !== "string") {
        throw new Error("unexpected path type");
      }
      const prefix = "https://discord.com/api/v10";
      if (path === `${prefix}/channels/fake-channel/messages?limit=100`) {
        return Promise.resolve(new Response(JSON.stringify(channelMessages)));
      }
      if (typeof path === "string" && path.startsWith(`${prefix}/guilds/fake-guild-id/members/`)) {
        const id = path.slice(-2);
        const apiUser: APIGuildMember = aGuildMemberWith({
          user: {
            id: `fake-id-${id}`,
            username: `fake-username-${id}`,
            global_name: `fake-global-name-${id}`,
            discriminator: "1234",
            avatar: "fake-avatar",
          },
        });

        return Promise.resolve(new Response(JSON.stringify(apiUser)));
      }
      if (path === `${prefix}/webhooks/DISCORD_APP_ID/fake-interaction-token/messages/@original`) {
        return Promise.resolve(new Response(JSON.stringify(apiMessage)));
      }
      if (path === `${prefix}/channels/fake-channel/messages`) {
        return Promise.resolve(new Response(JSON.stringify(apiMessage)));
      }
      if (path === `${prefix}/channels/fake-channel/messages/fake-message/threads`) {
        return Promise.resolve(new Response(JSON.stringify(apiMessage)));
      }
      if (path === `${prefix}/channels/fake-channel/messages/fake-message-delete`) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      if (path === `${prefix}/guilds/fake-guild-id`) {
        return Promise.resolve(new Response(JSON.stringify(guild)));
      }

      return Promise.reject(new Error(`Invalid path: ${path}`));
    });

    mockVerifyKey = vi.fn().mockResolvedValue(true);
    discordService = new DiscordService({
      env,
      logService,
      fetch: mockFetch,
      verifyKey: mockVerifyKey,
    });
  });

  describe("verifyDiscordRequest()", () => {
    const requestBody = JSON.stringify(pingInteraction);
    let request: Request;

    beforeEach(() => {
      request = new Request("https://example.com", {
        method: "POST",
        body: requestBody,
        headers: new Headers({
          "X-Signature-Ed25519": "fake-signature",
          "x-signature-timestamp": "fake-timestamp",
        }),
      });
    });

    it("verify the request", async () => {
      const result = await discordService.verifyDiscordRequest(request);

      expect(mockVerifyKey).toHaveBeenCalledWith(requestBody, "fake-signature", "fake-timestamp", "DISCORD_PUBLIC_KEY");
      expect(result).toEqual({
        interaction: pingInteraction,
        isValid: true,
        rawBody:
          '{"id":"fake-id","type":1,"application_id":"fake-application-id","token":"fake-token","version":1,"app_permissions":"","authorizing_integration_owners":{},"entitlements":[],"attachment_size_limit":10000}',
      });
    });

    it("returns 'isValid: false' if no signature is provided in request header", async () => {
      request.headers.delete("X-Signature-Ed25519");

      const result = await discordService.verifyDiscordRequest(request);

      expect(result).toEqual({
        isValid: false,
        rawBody:
          '{"id":"fake-id","type":1,"application_id":"fake-application-id","token":"fake-token","version":1,"app_permissions":"","authorizing_integration_owners":{},"entitlements":[],"attachment_size_limit":10000}',
      });
    });

    it("returns 'isValid: false' if no timestamp is provided in request header", async () => {
      request.headers.delete("x-signature-timestamp");

      const result = await discordService.verifyDiscordRequest(request);

      expect(result).toEqual({
        isValid: false,
        rawBody:
          '{"id":"fake-id","type":1,"application_id":"fake-application-id","token":"fake-token","version":1,"app_permissions":"","authorizing_integration_owners":{},"entitlements":[],"attachment_size_limit":10000}',
      });
    });

    it("returns 'isValid: false' if the request is invalid", async () => {
      mockVerifyKey.mockResolvedValue(false);

      const result = await discordService.verifyDiscordRequest(request);

      expect(result).toEqual({
        isValid: false,
        rawBody:
          '{"id":"fake-id","type":1,"application_id":"fake-application-id","token":"fake-token","version":1,"app_permissions":"","authorizing_integration_owners":{},"entitlements":[],"attachment_size_limit":10000}',
      });
    });

    it("returns 'isValid: false' if the request is invalid JSON", async () => {
      request = new Request("https://example.com", {
        method: "POST",
        body: "invalid-json",
        headers: new Headers({
          "X-Signature-Ed25519": "fake-signature",
          "x-signature-timestamp": "fake-timestamp",
        }),
      });

      const result = await discordService.verifyDiscordRequest(request);

      expect(result).toEqual({ isValid: false, rawBody: "invalid-json", error: "Invalid JSON" });
    });
  });

  describe("handleInteraction()", () => {
    describe("InteractionType.Ping", () => {
      it("returns a Pong response", async () => {
        const { response } = discordService.handleInteraction(pingInteraction);

        expect(await response.json()).toMatchInlineSnapshot(`
          {
            "type": 1,
          }
        `);
      });

      it("does not have a job to complete", () => {
        const { jobToComplete } = discordService.handleInteraction(pingInteraction);

        expect(jobToComplete).toBeUndefined();
      });
    });

    describe("InteractionType.ApplicationCommand", () => {
      it("returns an error response if no commands are loaded", async () => {
        const { response } = discordService.handleInteraction(applicationCommandInteractionStatsMatch);

        expect(response.status).toEqual(500);
        expect(await response.json()).toMatchInlineSnapshot(`
          {
            "error": "No commands found",
          }
        `);
      });

      it("returns an error response if the command is not found", async () => {
        discordService.setCommands(new Map());
        const { response } = discordService.handleInteraction(applicationCommandInteractionStatsMatch);

        expect(response.status).toEqual(400);
        expect(await response.json()).toMatchInlineSnapshot(`
          {
            "error": "Command not found",
          }
        `);
      });

      it("executes the command and returns the response and jobToComplete", async () => {
        const jobToCompleteFn = vi.fn().mockResolvedValue(undefined);
        const executeFn = vi.fn().mockReturnValue({ response: new JsonResponse({}), jobToComplete: jobToCompleteFn });
        const command = aTestCommandWith({
          data: [
            {
              name: applicationCommandInteractionStatsMatch.data.name,
              type: ApplicationCommandType.ChatInput,
              options: [],
              description: "some description",
              default_member_permissions: null,
            },
          ],
          executeFn,
        });
        discordService.setCommands(new Map([[applicationCommandInteractionStatsMatch.data.name, command]]));

        const { response, jobToComplete } = discordService.handleInteraction(applicationCommandInteractionStatsMatch);

        expect(executeFn).toHaveBeenCalledWith(applicationCommandInteractionStatsMatch);
        expect(await response.json()).toMatchInlineSnapshot(`{}`);
        expect(jobToComplete).toEqual(jobToCompleteFn);
      });
    });

    describe("InteractionType.MessageComponent", () => {
      describe("ComponentType.Button", () => {
        it("executes the command and returns the response and jobToComplete", async () => {
          const jobToCompleteFn = vi.fn().mockResolvedValue(undefined);
          const executeFn = vi.fn().mockReturnValue({ response: new JsonResponse({}), jobToComplete: jobToCompleteFn });
          const command = aTestCommandWith({
            data: [
              {
                type: InteractionType.MessageComponent,
                data: {
                  component_type: ComponentType.Button,
                  custom_id: "btn_yes",
                },
              },
            ],
            executeFn,
          });
          discordService.setCommands(new Map([["btn_yes", command]]));

          const { response, jobToComplete } = discordService.handleInteraction(fakeButtonClickInteraction);

          expect(executeFn).toHaveBeenCalledWith(fakeButtonClickInteraction);
          expect(await response.json()).toMatchInlineSnapshot(`{}`);
          expect(jobToComplete).toEqual(jobToCompleteFn);
        });

        it("returns an error response if no commands are loaded", async () => {
          const { response } = discordService.handleInteraction(fakeButtonClickInteraction);

          expect(response.status).toEqual(500);
          expect(await response.json()).toMatchInlineSnapshot(`
            {
              "error": "No commands found",
            }
          `);
        });

        it("returns an error response if the command is not found", async () => {
          discordService.setCommands(new Map());
          const { response } = discordService.handleInteraction(fakeButtonClickInteraction);

          expect(response.status).toEqual(400);
          expect(await response.json()).toMatchInlineSnapshot(`
            {
              "error": "Command not found",
            }
          `);
        });
      });
    });

    describe("InteractionType.ModalSubmit", () => {
      it("executes the command and returns the response and jobToComplete", async () => {
        const jobToCompleteFn = vi.fn().mockResolvedValue(undefined);
        const executeFn = vi.fn().mockReturnValue({ response: new JsonResponse({}), jobToComplete: jobToCompleteFn });
        const command = aTestCommandWith({
          data: [
            {
              type: InteractionType.ModalSubmit,
              data: {
                components: [],
                custom_id: "text_input",
              },
            },
          ],
          executeFn,
        });
        discordService.setCommands(new Map([["text_input_modal", command]]));

        const { response, jobToComplete } = discordService.handleInteraction(modalSubmitInteraction);

        expect(executeFn).toHaveBeenCalledWith(modalSubmitInteraction);
        expect(await response.json()).toMatchInlineSnapshot(`{}`);
        expect(jobToComplete).toEqual(jobToCompleteFn);
      });

      it("returns an error response if no commands are loaded", async () => {
        const { response } = discordService.handleInteraction(modalSubmitInteraction);

        expect(response.status).toEqual(500);
        expect(await response.json()).toMatchInlineSnapshot(`
          {
            "error": "No commands found",
          }
        `);
      });

      it("returns an error response if the command is not found", async () => {
        discordService.setCommands(new Map());
        const { response } = discordService.handleInteraction(modalSubmitInteraction);

        expect(response.status).toEqual(400);
        expect(await response.json()).toMatchInlineSnapshot(`
          {
            "error": "Command not found",
          }
        `);
      });
    });

    describe("InteractionType.ApplicationCommandAutocomplete", () => {
      it("returns an error response", async () => {
        const { response } = discordService.handleInteraction({
          type: InteractionType.ApplicationCommandAutocomplete,
        } as APIInteraction);

        expect(response.status).toEqual(200);
        expect(await response.json()).toMatchInlineSnapshot(`
          {
            "data": {
              "content": "Autocomplete not implemented",
              "flags": 64,
            },
            "type": 4,
          }
        `);
      });
    });
  });

  describe("extractSubcommand()", () => {
    it("returns subcommand data", () => {
      const subcommand = discordService.extractSubcommand(
        applicationCommandInteractionStatsMatch,
        applicationCommandInteractionStatsMatch.data.name,
      );

      expect(subcommand).toEqual({
        name: "match",
        options: [
          { name: "id", type: ApplicationCommandOptionType.String, value: "d81554d7-ddfe-44da-a6cb-000000000ctf" },
        ],
        mappedOptions: new Map([["id", "d81554d7-ddfe-44da-a6cb-000000000ctf"]]),
      });
    });

    it("throws an error if the interaction type is not ChatInput", () => {
      expect(() =>
        discordService.extractSubcommand(
          {
            ...applicationCommandInteractionStatsMatch,
            type: InteractionType.ApplicationCommand,
            data: {
              type: ApplicationCommandType.Message,
              name: "match",
              id: "fake-id",
              resolved: {
                messages: {},
              },
              target_id: "fake-target-id",
            },
          },
          applicationCommandInteractionStatsMatch.data.name,
        ),
      ).toThrow("Unexpected interaction type");
    });

    it("throws an error if the interaction name does not match", () => {
      expect(() => discordService.extractSubcommand(applicationCommandInteractionStatsMatch, "fake-name")).toThrow(
        "Unexpected interaction name",
      );
    });

    it("throws an error if no subcommand is found", () => {
      expect(() =>
        discordService.extractSubcommand(
          {
            ...applicationCommandInteractionStatsMatch,
            data: {
              type: ApplicationCommandType.ChatInput,
              name: applicationCommandInteractionStatsMatch.data.name,
              id: "fake-id",
              resolved: {},
            },
          },
          applicationCommandInteractionStatsMatch.data.name,
        ),
      ).toThrow("No subcommand found");
    });
  });

  describe("extractModalSubmitData()", () => {
    it("returns a map of the modal submit data", () => {
      const data = discordService.extractModalSubmitData(modalSubmitInteraction);

      expect(data).toEqual(new Map([["text_input", "Hello!"]]));
    });

    it("extracts labelled text inputs without treating other components as text", () => {
      const data = discordService.extractModalSubmitData({
        ...modalSubmitInteraction,
        data: {
          ...modalSubmitInteraction.data,
          components: [
            { id: 1, type: ComponentType.TextDisplay },
            {
              id: 2,
              type: ComponentType.Label,
              component: { id: 3, type: ComponentType.TextInput, custom_id: "first", value: "Hello" },
            },
            {
              id: 4,
              type: ComponentType.Label,
              component: { id: 5, type: ComponentType.Checkbox, custom_id: "checkbox", value: true },
            },
            {
              id: 6,
              type: ComponentType.Label,
              component: { id: 7, type: ComponentType.TextInput, custom_id: "second", value: "World" },
            },
          ],
        },
      });

      expect(data).toEqual(
        new Map([
          ["first", "Hello"],
          ["second", "World"],
        ]),
      );
    });
  });

  describe("getTeamsFromQueueResult()", () => {
    it("returns QueueData of the found queue", async () => {
      const result = Preconditions.checkExists(
        await discordService.getTeamsFromQueueResult("fake-guild-id", "fake-channel", 7),
      );
      const queueMessage = Preconditions.checkExists(channelMessages[1]);

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel/messages?limit=100", {
        body: null,
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "GET",
        queryParameters: {
          limit: 100,
        },
      });

      expect(result.message).toEqual(queueMessage);
      expect(result.queue).toEqual(7);
      expect(result.timestamp).toEqual(new Date("2024-12-06T11:05:39.576Z"));
      expect(result.teams).toHaveLength(2);
      expect(result.teams[0]?.name).toBe("Eagle");
      expect(result.teams[0]?.players).toHaveLength(4);
      expect(result.teams[1]?.name).toBe("__Cobra__");
      expect(result.teams[1]?.players).toHaveLength(4);
    });

    it("throws EndUserError if no queue is found", async () => {
      await expect(discordService.getTeamsFromQueueResult("fake-guild-id", "fake-channel", 1000)).rejects.toThrow(
        new EndUserError(
          "No queue found within the last 100 messages of <#fake-channel>, with queue number 1000. If the results are in a different channel to this one, please specify the channel with the `/stats neatqueue channel:` option.",
          {
            errorType: EndUserErrorType.WARNING,
            handled: true,
          },
        ),
      );
    });

    it("does not match a queue whose number only starts with the requested queue number", async () => {
      const longerQueueMessage = {
        ...channelMessages[1],
        embeds: [{ ...channelMessages[1]?.embeds[0], title: "🏆 Winner For Queue#777 🏆" }],
      };
      mockFetch.mockClear().mockResolvedValue(new Response(JSON.stringify([longerQueueMessage])));

      await expect(discordService.getTeamsFromQueueResult("fake-guild-id", "fake-channel", 77)).rejects.toThrow(
        EndUserError,
      );
    });

    it("falls back to message timestamp when embed timestamp is missing", async () => {
      const messageWithoutEmbedTimestamp = {
        ...channelMessages[1],
        timestamp: "2024-12-06T15:30:00.000Z",
        embeds: [
          {
            ...channelMessages[1]?.embeds[0],
            timestamp: undefined,
          },
        ],
      };

      mockFetch.mockClear().mockImplementation(async (path) => {
        if (typeof path !== "string") {
          throw new Error("unexpected path type");
        }
        const prefix = "https://discord.com/api/v10";
        if (path === `${prefix}/channels/fake-channel/messages?limit=100`) {
          return Promise.resolve(new Response(JSON.stringify([messageWithoutEmbedTimestamp])));
        }
        if (typeof path === "string" && path.startsWith(`${prefix}/guilds/fake-guild-id/members/`)) {
          const id = path.slice(-2);
          const apiUser: APIGuildMember = aGuildMemberWith({
            user: {
              id: `fake-id-${id}`,
              username: `fake-username-${id}`,
              global_name: `fake-global-name-${id}`,
              discriminator: "1234",
              avatar: "fake-avatar",
            },
          });

          return Promise.resolve(new Response(JSON.stringify(apiUser)));
        }

        return Promise.reject(new Error(`Invalid path: ${path}`));
      });

      const result = Preconditions.checkExists(
        await discordService.getTeamsFromQueueResult("fake-guild-id", "fake-channel", 7),
      );

      expect(result.timestamp).toEqual(new Date("2024-12-06T15:30:00.000Z"));
    });
  });

  describe("getTeamsFromMessage()", () => {
    const neatQueueMessage: APIMessage = {
      ...Preconditions.checkExists(channelMessages[1]),
      author: {
        id: "857633321064595466",
        username: "NeatQueue",
        bot: true,
      } as APIMessage["author"],
    };

    it("returns QueueData when given a valid NeatQueue result message", async () => {
      mockFetch.mockImplementation(async (path) => {
        if (typeof path !== "string") {
          throw new Error("unexpected path type");
        }
        const prefix = "https://discord.com/api/v10";
        if (typeof path === "string" && path.startsWith(`${prefix}/guilds/fake-guild-id/members/`)) {
          const id = path.slice(-2);
          const apiUser: APIGuildMember = aGuildMemberWith({
            user: {
              id: `fake-id-${id}`,
              username: `fake-username-${id}`,
              global_name: `fake-global-name-${id}`,
              discriminator: "1234",
              avatar: "fake-avatar",
            },
          });

          return Promise.resolve(new Response(JSON.stringify(apiUser)));
        }

        return Promise.reject(new Error(`Invalid path: ${path}`));
      });

      const result = await discordService.getTeamsFromMessage("fake-guild-id", neatQueueMessage);

      expect(result.queue).toBe(7);
      expect(result.teams).toHaveLength(2);
      expect(result.teams[0]?.name).toBe("Eagle");
      expect(result.teams[1]?.name).toBe("__Cobra__");
    });

    it("falls back to the Discord user when a player has left the server", async () => {
      mockFetch.mockImplementation(async (path) => {
        if (typeof path !== "string") {
          throw new Error("unexpected path type");
        }
        const prefix = "https://discord.com/api/v10";
        const id = path.slice(-2);
        if (path.startsWith(`${prefix}/guilds/fake-guild-id/members/`)) {
          if (id === "09") {
            return Promise.resolve(
              new Response(JSON.stringify({ message: "Unknown Member", code: 10007 }), { status: 404 }),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify(aGuildMemberWith({ user: { ...aGuildMemberWith().user, id: `fake-id-${id}` } })),
            ),
          );
        }
        if (path.startsWith(`${prefix}/users/`)) {
          return Promise.resolve(
            new Response(JSON.stringify({ ...aGuildMemberWith().user, id: `fake-id-${id}`, username: "departed" })),
          );
        }

        return Promise.reject(new Error(`Invalid path: ${path}`));
      });

      const result = await discordService.getTeamsFromMessage("fake-guild-id", neatQueueMessage);

      const departed = result.teams.flatMap((team) => team.players).find((player) => player.user.id === "fake-id-09");
      expect(departed?.user.username).toBe("departed");
      expect(departed?.nick).toBeUndefined();
    });

    it("throws error if message is not from NeatQueue bot", async () => {
      const nonBotMessage: APIMessage = {
        ...neatQueueMessage,
        author: {
          id: "123456789",
          username: "NotNeatQueue",
          bot: false,
        } as APIMessage["author"],
      };

      await expect(discordService.getTeamsFromMessage("fake-guild-id", nonBotMessage)).rejects.toThrow(
        new EndUserError("This message is not from NeatQueue.", { errorType: EndUserErrorType.ERROR, handled: true }),
      );
    });

    it("throws error if message has no embeds", async () => {
      const noEmbedMessage: APIMessage = {
        ...neatQueueMessage,
        embeds: [],
      };

      await expect(discordService.getTeamsFromMessage("fake-guild-id", noEmbedMessage)).rejects.toThrow(
        new EndUserError("This NeatQueue message doesn't contain team information.", {
          errorType: EndUserErrorType.ERROR,
          handled: true,
        }),
      );
    });

    it("throws error if message is not a result message", async () => {
      const nonResultMessage: APIMessage = {
        ...neatQueueMessage,
        embeds: [
          {
            title: "⚔️ Queue#123",
            fields: [],
          },
        ],
      };

      await expect(discordService.getTeamsFromMessage("fake-guild-id", nonResultMessage)).rejects.toThrow(
        new EndUserError("This NeatQueue message doesn't contain series results.", {
          errorType: EndUserErrorType.ERROR,
          handled: true,
        }),
      );
    });
  });

  describe("bulkDeleteMessages()", () => {
    it("calls bulkDelete endpoint with correct parameters", async () => {
      mockFetch.mockImplementation(async (path) => {
        if (
          typeof path === "string" &&
          path === "https://discord.com/api/v10/channels/fake-channel-id/messages/bulk-delete"
        ) {
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.reject(new Error(`Invalid path: ${typeof path === "string" ? path : "non-string path"}`));
      });

      await discordService.bulkDeleteMessages("fake-channel-id", ["msg1", "msg2"], "Test deletion");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/channels/fake-channel-id/messages/bulk-delete",
        expect.objectContaining({
          body: JSON.stringify({ messages: ["msg1", "msg2"] }),
          method: "POST",
        }),
      );

      const [callArgs] = mockFetch.mock.calls;
      expect(callArgs?.[1]?.headers).toBeDefined();
    });

    it("falls back to single delete when only one message", async () => {
      const deleteSpy = vi.spyOn(discordService, "deleteMessage").mockResolvedValue();

      await discordService.bulkDeleteMessages("fake-channel-id", ["msg1"], "Single delete");

      expect(deleteSpy).toHaveBeenCalledWith("fake-channel-id", "msg1", "Single delete");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("does nothing when there are no messages to delete", async () => {
      const deleteSpy = vi.spyOn(discordService, "deleteMessage");

      await discordService.bulkDeleteMessages("fake-channel-id", [], "Nothing to delete");

      expect(deleteSpy).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("throws error if message count is > 100", async () => {
      const manyMessages = Array.from({ length: 101 }, (_, i) => `msg${i.toString()}`);

      await expect(discordService.bulkDeleteMessages("fake-channel-id", manyMessages, "Too many")).rejects.toThrow(
        new Error("Message IDs length must be between 2 and 100 for bulk delete."),
      );
    });
  });

  describe("searchGuildMembers()", () => {
    it("searches guild members by query with the maximum result limit", async () => {
      const member = aGuildMemberWith();
      mockFetch.mockResolvedValue(new Response(JSON.stringify([member])));

      const result = await discordService.searchGuildMembers("fake-guild-id", "Some Player");

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringMatching(/\/guilds\/fake-guild-id\/members\/search\?query=Some(%20|\+)Player&limit=1000$/),
        expect.objectContaining({ method: "GET" }),
      );
      expect(result).toEqual([member]);
    });
  });

  describe("getTeamsFromSeriesOverview()", () => {
    function anOverviewMessageWith(description: string): APIMessage {
      return {
        ...apiMessage,
        id: "overview-message-id",
        timestamp: "2026-10-03T05:07:09.000Z",
        embeds: [
          {
            type: EmbedType.Rich,
            color: EmbedColors.INFO,
            title: "Series stats for queue #20261003050709 (🦅 2:1 🐍)",
            description,
          },
        ],
      };
    }

    it("builds queue data from the overview's team lines", async () => {
      const getGuildMemberSpy = vi
        .spyOn(discordService, "getGuildMember")
        .mockImplementation(async (_guildId, userId) =>
          Promise.resolve(aGuildMemberWith({ user: { ...aGuildMemberWith().user, id: userId } })),
        );
      const message = anOverviewMessageWith(
        "**Eagle:** <@111> <@222> gamertag05 gamertag09\n**Cobra:** <@333> unlinked-player\n\n-# Start time: x",
      );

      const result = await discordService.getTeamsFromSeriesOverview("fake-guild-id", message, 20261003050709);

      expect(getGuildMemberSpy).toHaveBeenCalledTimes(3);
      expect(result.message).toBe(message);
      expect(result.queue).toBe(20261003050709);
      expect(result.timestamp).toEqual(new Date("2026-10-03T05:07:09.000Z"));
      expect(result.teams.map((team) => [team.name, team.players.map((player) => player.user.id)])).toEqual([
        ["Eagle", ["111", "222"]],
        ["Cobra", ["333"]],
      ]);
      expect(result.teams.map((team) => team.unlinkedGamertags)).toEqual([
        ["gamertag05 gamertag09"],
        ["unlinked-player"],
      ]);
    });

    it("throws when the overview does not list two teams", async () => {
      const message = anOverviewMessageWith("-# Start time: x");

      await expect(discordService.getTeamsFromSeriesOverview("fake-guild-id", message, 20261003050709)).rejects.toThrow(
        "Could not read the teams from the series stats for queue #20261003050709.",
      );
    });
  });

  describe("getTeamsFromQueueChannel()", () => {
    const activeTeamsMessages = [
      {
        id: "1234567890123456789",
        type: 0,
        content: "",
        channel_id: "fake-channel",
        author: {
          id: "857633321064595466", // NEAT_QUEUE_BOT_USER_ID
          username: "NeatQueue",
          discriminator: "0",
          avatar: null,
          bot: true,
          system: false,
          mfa_enabled: false,
          banner: null,
          accent_color: null,
          locale: "en-US",
          verified: true,
          email: null,
          flags: 0,
          premium_type: 0,
          public_flags: 0,
        },
        attachments: [],
        embeds: [
          {
            type: "rich",
            title: "⚔️ Queue#4680",
            color: 5814783,
            timestamp: "2024-12-06T12:00:00.000Z",
            fields: [
              {
                name: "__Eagle__",
                value: "<@000000000000000001>\n<@000000000000000002>\n<@000000000000000003>\n<@000000000000000004>",
                inline: true,
              },
              {
                name: "__Cobra__",
                value: "<@000000000000000005>\n<@000000000000000006>\n<@000000000000000007>\n<@000000000000000008>",
                inline: true,
              },
            ],
          },
        ],
        mentions: [],
        mention_roles: [],
        pinned: false,
        mention_everyone: false,
        tts: false,
        timestamp: "2024-12-06T12:00:00.000Z",
        edited_timestamp: null,
        flags: 0,
        components: [],
        webhook_id: null,
      },
    ];

    it("returns QueueData for active teams message", async () => {
      mockFetch.mockImplementation(async () =>
        Promise.resolve(
          new Response(JSON.stringify(activeTeamsMessages), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );

      const result = Preconditions.checkExists(
        await discordService.getTeamsFromQueueChannel("fake-guild-id", "fake-channel"),
      );

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel/messages?limit=100", {
        body: null,
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "GET",
        queryParameters: {
          limit: 100,
        },
      });

      expect(result.queue).toEqual(4680);
      expect(result.timestamp).toEqual(new Date("2024-12-06T12:00:00.000Z"));
      expect(result.teams).toHaveLength(2);
      expect(result.teams[0]?.name).toBe("Eagle"); // Cleaned (removed __)
      expect(result.teams[0]?.players).toHaveLength(4);
      expect(result.teams[1]?.name).toBe("Cobra"); // Cleaned (removed __)
      expect(result.teams[1]?.players).toHaveLength(4);
    });

    it("throws error if no NeatQueue messages found", async () => {
      const nonNeatQueueMessages = [
        {
          ...apiMessage,
          author: {
            ...apiMessage.author,
            id: "different-bot-id",
            bot: true,
          },
        },
      ];

      mockFetch.mockResolvedValue(
        new Response(JSON.stringify(nonNeatQueueMessages), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await expect(discordService.getTeamsFromQueueChannel("fake-guild-id", "fake-channel")).rejects.toThrow(
        "This channel doesn't appear to be a NeatQueue channel. No messages from NeatQueue found.",
      );
    });

    it("throws error if no active teams message found", async () => {
      const messagesWithoutActiveTeams = [
        {
          ...channelMessages[0],
          author: {
            ...channelMessages[0]?.author,
            id: "857633321064595466", // NEAT_QUEUE_BOT_USER_ID
            bot: true,
          },
        },
      ];

      mockFetch.mockResolvedValue(
        new Response(JSON.stringify(messagesWithoutActiveTeams), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await expect(discordService.getTeamsFromQueueChannel("fake-guild-id", "fake-channel")).rejects.toThrow(
        "No active queue found in this channel. Try again after teams have been assigned.",
      );
    });

    it("throws error if queue number cannot be extracted", async () => {
      const invalidTeamsMessage = [
        {
          ...activeTeamsMessages[activeTeamsMessages.length - 1],
          embeds: [
            {
              ...activeTeamsMessages[activeTeamsMessages.length - 1]?.embeds[0],
              title: "⚔️ Queue#0", // Will match pattern but extract as 0 (invalid)
            },
          ],
        },
      ];

      mockFetch.mockResolvedValue(
        new Response(JSON.stringify(invalidTeamsMessage), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      await expect(discordService.getTeamsFromQueueChannel("fake-guild-id", "fake-channel")).rejects.toThrow(
        "Could not extract queue number from active teams message.",
      );
    });

    it("caches discovered active queue number", async () => {
      const appDataPutSpy: MockInstance<typeof env.APP_DATA.put> = vi.spyOn(env.APP_DATA, "put").mockResolvedValue();

      mockFetch.mockImplementation(async () =>
        Promise.resolve(
          new Response(JSON.stringify(activeTeamsMessages), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );

      await discordService.getTeamsFromQueueChannel("fake-guild-id", "fake-channel");

      await vi.waitFor(() => {
        expect(appDataPutSpy).toHaveBeenCalledWith(
          "live-tracker:active-queue:fake-guild-id:fake-channel",
          JSON.stringify({
            guildId: "fake-guild-id",
            channelId: "fake-channel",
            queueNumber: 4680,
          }),
          { expirationTtl: 60 * 5 },
        );
      });
    });

    it("continues queue discovery when caching active queue number fails", async () => {
      const cacheWriteError = new Error("KV put failed");
      vi.spyOn(env.APP_DATA, "put").mockRejectedValue(cacheWriteError);
      const logWarnSpy = vi.spyOn(logService, "warn");

      mockFetch.mockImplementation(async () =>
        Promise.resolve(
          new Response(JSON.stringify(activeTeamsMessages), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );

      const queueData = Preconditions.checkExists(
        await discordService.getTeamsFromQueueChannel("fake-guild-id", "fake-channel"),
      );

      expect(queueData.queue).toBe(4680);
      await vi.waitFor(() => {
        expect(logWarnSpy).toHaveBeenCalledWith(
          cacheWriteError,
          new Map([
            ["cacheKey", "live-tracker:active-queue:fake-guild-id:fake-channel"],
            ["reason", "Failed to cache active queue number"],
          ]),
        );
      });
    });

    it("getActiveQueueNumber returns cached value without Discord API call", async () => {
      const cachedLookup = {
        guildId: "fake-guild-id",
        channelId: "fake-channel",
        queueNumber: 4680,
      };
      vi.spyOn(env.APP_DATA, "get").mockResolvedValue(cachedLookup as never);

      const queueNumber = await discordService.getActiveQueueNumber("fake-guild-id", "fake-channel");

      expect(queueNumber).toBe(4680);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("getActiveQueueNumber falls back to Discord lookup when cache payload is invalid", async () => {
      vi.spyOn(env.APP_DATA, "get").mockResolvedValue({
        guildId: "fake-guild-id",
        channelId: "fake-channel",
        queueNumber: 0,
      } as never);

      mockFetch.mockImplementation(async () =>
        Promise.resolve(
          new Response(JSON.stringify(activeTeamsMessages), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );

      const queueNumber = await discordService.getActiveQueueNumber("fake-guild-id", "fake-channel");

      expect(queueNumber).toBe(4680);
      expect(mockFetch).toHaveBeenCalled();
    });

    it("getActiveQueueNumber returns null when no active queue is found", async () => {
      vi.spyOn(env.APP_DATA, "get").mockResolvedValue(null as never);

      const neatQueueMessagesWithoutActiveQueue = [
        {
          ...activeTeamsMessages[0],
          embeds: [
            {
              ...activeTeamsMessages[0]?.embeds[0],
              title: "Queue status",
            },
          ],
        },
      ];

      mockFetch.mockResolvedValue(
        new Response(JSON.stringify(neatQueueMessagesWithoutActiveQueue), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      const queueNumber = await discordService.getActiveQueueNumber("fake-guild-id", "fake-channel");

      expect(queueNumber).toBeNull();
    });

    it("getActiveQueueNumber falls back to Discord lookup when cache read fails", async () => {
      const cacheReadError = new Error("KV get failed");
      vi.spyOn(env.APP_DATA, "get").mockImplementation(async (...args) => {
        const [key] = args;
        if (!Array.isArray(key) && key === "live-tracker:active-queue:fake-guild-id:fake-channel") {
          return Promise.reject(cacheReadError);
        }

        return Promise.resolve(null as never);
      });
      const logWarnSpy = vi.spyOn(logService, "warn");

      mockFetch.mockImplementation(async () =>
        Promise.resolve(
          new Response(JSON.stringify(activeTeamsMessages), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
      );

      const queueNumber = await discordService.getActiveQueueNumber("fake-guild-id", "fake-channel");

      expect(queueNumber).toBe(4680);
      expect(mockFetch).toHaveBeenCalled();
      expect(logWarnSpy).toHaveBeenCalledWith(
        cacheReadError,
        new Map([
          ["cacheKey", "live-tracker:active-queue:fake-guild-id:fake-channel"],
          ["reason", "Failed to read cached active queue number"],
        ]),
      );
    });
  });

  describe("updateDeferredReply()", () => {
    it("updates the deferred reply", async () => {
      const data = { content: "fake-content" };
      const response = await discordService.updateDeferredReply("fake-interaction-token", data);

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/webhooks/DISCORD_APP_ID/fake-interaction-token/messages/@original",
        {
          body: JSON.stringify(data),
          headers: new Headers({
            Authorization: "Bot DISCORD_TOKEN",
            "content-type": "application/json;charset=UTF-8",
          }),
          method: "PATCH",
        },
      );

      expect(response).toEqual(apiMessage);
    });

    it("preserves the leaderboard message and replaces a previous temporary error", async () => {
      const message: APIMessage = {
        ...apiMessage,
        embeds: [{ title: "Leaderboard" }, { title: "Old error", footer: { text: "Temporary leaderboard error" } }],
        components: [
          {
            type: ComponentType.ActionRow,
            components: [],
          },
        ],
      };
      const error = new Error("Leaderboard unavailable");

      await discordService.updateDeferredReplyWithError("fake-interaction-token", error, {
        preserveMessage: message,
        errorEmbedFooter: "Temporary leaderboard error",
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/webhooks/DISCORD_APP_ID/fake-interaction-token/messages/@original",
        expect.objectContaining({
          body: JSON.stringify({
            embeds: [
              { title: "Leaderboard" },
              {
                title: "Something went wrong",
                description: "An unexpected error has occurred. It has been logged. Sorry for the inconvenience.",
                color: 16_711_680,
                fields: [],
                footer: { text: "Temporary leaderboard error" },
              },
            ],
            components: message.components,
          }),
        }),
      );
    });

    it("preserves embeds without footers when no error footer is provided", async () => {
      const message: APIMessage = {
        ...apiMessage,
        embeds: [{ title: "Leaderboard" }, { title: "No footer embed", description: "Keep me" }],
        components: [
          {
            type: ComponentType.ActionRow,
            components: [],
          },
        ],
      };
      const error = new Error("Leaderboard unavailable");

      await discordService.updateDeferredReplyWithError("fake-interaction-token", error, {
        preserveMessage: message,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/webhooks/DISCORD_APP_ID/fake-interaction-token/messages/@original",
        expect.objectContaining({
          body: JSON.stringify({
            embeds: [
              { title: "Leaderboard" },
              { title: "No footer embed", description: "Keep me" },
              {
                title: "Something went wrong",
                description: "An unexpected error has occurred. It has been logged. Sorry for the inconvenience.",
                color: 16_711_680,
                fields: [],
              },
            ],
            components: message.components,
          }),
        }),
      );
    });

    it("keeps only the most recent preserved embeds when appending an error embed", async () => {
      const message: APIMessage = {
        ...apiMessage,
        embeds: Array.from({ length: 10 }, (_, index) => ({ title: `Embed ${index.toString()}` })),
      };
      const error = new Error("Leaderboard unavailable");

      await discordService.updateDeferredReplyWithError("fake-interaction-token", error, {
        preserveMessage: message,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/webhooks/DISCORD_APP_ID/fake-interaction-token/messages/@original",
        expect.objectContaining({
          body: JSON.stringify({
            embeds: [
              { title: "Embed 1" },
              { title: "Embed 2" },
              { title: "Embed 3" },
              { title: "Embed 4" },
              { title: "Embed 5" },
              { title: "Embed 6" },
              { title: "Embed 7" },
              { title: "Embed 8" },
              { title: "Embed 9" },
              {
                title: "Something went wrong",
                description: "An unexpected error has occurred. It has been logged. Sorry for the inconvenience.",
                color: 16_711_680,
                fields: [],
              },
            ],
            components: [],
          }),
        }),
      );
    });

    it("appends the error actions after the preserved components", async () => {
      const preservedRow: APIMessageTopLevelComponent = {
        type: ComponentType.ActionRow,
        components: [
          { type: ComponentType.Button, style: ButtonStyle.Link, label: "View", url: "https://example.com" },
        ],
      };
      const message: APIMessage = { ...apiMessage, embeds: [{ title: "Series overview" }], components: [preservedRow] };
      const error = new EndUserError("Missing permissions", { actions: ["retry"] });

      await discordService.updateDeferredReplyWithError("fake-interaction-token", error, {
        preserveMessage: message,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/webhooks/DISCORD_APP_ID/fake-interaction-token/messages/@original",
        expect.objectContaining({
          body: JSON.stringify({
            embeds: [{ title: "Series overview" }, error.discordEmbed],
            components: [preservedRow, ...error.discordActions],
          }),
        }),
      );
    });
    it("logs why the error embed could not be delivered", async () => {
      mockFetch.mockRejectedValue(new Error("Unknown Message"));
      const errorSpy = vi.spyOn(logService, "error");

      const result = await discordService.updateDeferredReplyWithError(
        "fake-interaction-token",
        new Error("Leaderboard unavailable"),
        { preserveMessage: apiMessage },
      );

      expect(result).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Unknown Message" }),
        new Map([
          ["reason", "Failed to deliver error embed, leaving the user without feedback"],
          ["originalError", "Leaderboard unavailable"],
          ["preservedMessageId", apiMessage.id],
        ]),
      );
    });
  });

  describe("updateMessageWithError()", () => {
    it("replaces a previous temporary error embed when an error footer is provided", async () => {
      mockFetch.mockImplementation(async (path) => {
        if (path === "https://discord.com/api/v10/channels/fake-channel/messages/fake-message") {
          return Promise.resolve(new Response(JSON.stringify(apiMessage)));
        }
        return Promise.reject(new Error(`Invalid path: ${typeof path === "string" ? path : "non-string path"}`));
      });
      const message: APIMessage = {
        ...apiMessage,
        embeds: [{ title: "Leaderboard" }, { title: "Old error", footer: { text: "Temporary leaderboard error" } }],
      };
      const error = new Error("Leaderboard unavailable");

      await discordService.updateMessageWithError("fake-channel", "fake-message", error, {
        preserveMessage: message,
        errorEmbedFooter: "Temporary leaderboard error",
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/channels/fake-channel/messages/fake-message",
        expect.objectContaining({
          body: JSON.stringify({
            embeds: [
              { title: "Leaderboard" },
              {
                title: "Something went wrong",
                description: "An unexpected error has occurred. It has been logged. Sorry for the inconvenience.",
                color: 16_711_680,
                fields: [],
                footer: { text: "Temporary leaderboard error" },
              },
            ],
          }),
          method: "PATCH",
        }),
      );
    });

    it("preserves embeds without footers when no error footer is provided", async () => {
      mockFetch.mockImplementation(async (path) => {
        if (path === "https://discord.com/api/v10/channels/fake-channel/messages/fake-message") {
          return Promise.resolve(new Response(JSON.stringify(apiMessage)));
        }
        return Promise.reject(new Error(`Invalid path: ${typeof path === "string" ? path : "non-string path"}`));
      });
      const message: APIMessage = {
        ...apiMessage,
        embeds: [{ title: "Leaderboard" }, { title: "No footer embed", description: "Keep me too" }],
      };
      const error = new Error("Leaderboard unavailable");

      await discordService.updateMessageWithError("fake-channel", "fake-message", error, {
        preserveMessage: message,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/channels/fake-channel/messages/fake-message",
        expect.objectContaining({
          body: JSON.stringify({
            embeds: [
              { title: "Leaderboard" },
              { title: "No footer embed", description: "Keep me too" },
              {
                title: "Something went wrong",
                description: "An unexpected error has occurred. It has been logged. Sorry for the inconvenience.",
                color: 16_711_680,
                fields: [],
              },
            ],
          }),
          method: "PATCH",
        }),
      );
    });

    it("skips service-level error logging when explicitly suppressed", async () => {
      mockFetch.mockImplementation(async (path) => {
        if (path === "https://discord.com/api/v10/channels/fake-channel/messages/fake-message") {
          return Promise.resolve(new Response(JSON.stringify(apiMessage)));
        }
        return Promise.reject(new Error(`Invalid path: ${typeof path === "string" ? path : "non-string path"}`));
      });
      const errorSpy = vi.spyOn(logService, "error");

      await discordService.updateMessageWithError("fake-channel", "fake-message", new Error("already logged"), {
        suppressErrorLogging: true,
      });

      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("logs the target channel and message when the error embed could not be delivered", async () => {
      mockFetch.mockRejectedValue(new Error("Missing Access"));
      const errorSpy = vi.spyOn(logService, "error");

      const result = await discordService.updateMessageWithError(
        "fake-channel",
        "fake-message",
        new Error("Leaderboard unavailable"),
      );

      expect(result).toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Missing Access" }),
        new Map([
          ["reason", "Failed to deliver error embed, leaving the user without feedback"],
          ["originalError", "Leaderboard unavailable"],
          ["preservedMessageId", null],
          ["channelId", "fake-channel"],
          ["messageId", "fake-message"],
        ]),
      );
    });
  });

  describe("getGuildIconUrl()", () => {
    it("returns the correct guild icon URL", () => {
      const url = discordService.getGuildIconUrl("fake-guild-id", "fake-icon-hash");

      expect(url).toBe("https://cdn.discordapp.com/icons/fake-guild-id/fake-icon-hash.webp?animated=true");
    });

    it("returns null if no icon hash is provided", () => {
      const url = discordService.getGuildIconUrl("fake-guild-id", null);

      expect(url).toBeNull();
    });
  });

  describe("getGuild()", () => {
    it("fetches the guild from the Discord API", async () => {
      const result = await discordService.getGuild("fake-guild-id");

      expect(result).toEqual(guild);
    });
  });

  describe("getGuildPreferredLocale()", () => {
    it("returns the guild preferred locale", async () => {
      vi.spyOn(discordService, "getGuild").mockResolvedValue({ ...guild, preferred_locale: Locale.French });

      const locale = await discordService.getGuildPreferredLocale("fake-guild-id");

      expect(locale).toBe(Locale.French);
    });

    it("returns English US and logs warning when guild lookup fails", async () => {
      const error = new Error("Discord unavailable");
      vi.spyOn(discordService, "getGuild").mockRejectedValue(error);
      const warnSpy = vi.spyOn(logService, "warn");

      const locale = await discordService.getGuildPreferredLocale("fake-guild-id");

      expect(locale).toBe(Locale.EnglishUS);
      expect(warnSpy).toHaveBeenCalledWith(
        error,
        new Map([
          ["guildId", "fake-guild-id"],
          ["reason", "Failed to load guild preferred locale"],
        ]),
      );
    });
  });

  describe("getMessageFromInteractionToken()", () => {
    it("fetches the message", async () => {
      const response = await discordService.getMessageFromInteractionToken("fake-interaction-token");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/webhooks/DISCORD_APP_ID/fake-interaction-token/messages/@original",
        {
          body: null,
          headers: new Headers({
            Authorization: "Bot DISCORD_TOKEN",
            "content-type": "application/json;charset=UTF-8",
          }),
          method: "GET",
        },
      );

      expect(response).toEqual(apiMessage);
    });
  });

  describe("searchGuildMessages()", () => {
    it("serializes array query parameters as repeated search params", async () => {
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            doing_deep_historical_index: false,
            total_results: 0,
            messages: [],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      );

      await discordService.searchGuildMessages("fake-guild-id", {
        content: "Series stats for queue #7777",
        author_id: ["user-1", "user-2"],
        author_type: [MessageSearchAuthorType.Bot],
        sort_by: MessageSearchSortMode.Timestamp,
        sort_order: "desc",
        limit: 25,
      });

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/guilds/fake-guild-id/messages/search?content=Series+stats+for+queue+%237777&author_id=user-1&author_id=user-2&author_type=bot&sort_by=timestamp&sort_order=desc&limit=25",
        {
          body: null,
          headers: new Headers({
            Authorization: "Bot DISCORD_TOKEN",
            "content-type": "application/json;charset=UTF-8",
          }),
          method: "GET",
          queryParameters: {
            content: "Series stats for queue #7777",
            author_id: ["user-1", "user-2"],
            author_type: [MessageSearchAuthorType.Bot],
            sort_by: MessageSearchSortMode.Timestamp,
            sort_order: "desc",
            limit: 25,
          },
        },
      );
    });
  });

  describe("createMessage()", () => {
    it("creates a message", async () => {
      const data = { content: "fake-content" };
      const response = await discordService.createMessage("fake-channel", data);

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel/messages", {
        body: JSON.stringify(data),
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "POST",
      });

      expect(response).toEqual(apiMessage);
    });

    it("throws an error if discord api returns an error", async () => {
      mockFetch.mockResolvedValue(new Response("Bad request", { status: 400, statusText: "Bad request" }));

      await expect(discordService.createMessage("fake-channel", { content: "fake-content" })).rejects.toThrow(
        new Error(`Failed to fetch data from Discord API (HTTP 400): Bad request`),
      );
    });

    it("returns empty data when the response status is 204", async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 204 }));

      const response = await discordService.createMessage("fake-channel", { content: "fake-content" });

      expect(response).toEqual({});
    });
  });

  describe("startThreadFromMessage()", () => {
    it("starts a thread", async () => {
      const data = {
        name: "fake-name",
        auto_archive_duration: 60,
      };
      const response = await discordService.startThreadFromMessage("fake-channel", "fake-message", "fake-name");

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/channels/fake-channel/messages/fake-message/threads",
        {
          body: JSON.stringify(data),
          headers: new Headers({
            Authorization: "Bot DISCORD_TOKEN",
            "content-type": "application/json;charset=UTF-8",
          }),
          method: "POST",
        },
      );

      expect(response).toEqual(apiMessage);
    });

    it("throws an error if the thread name is too long", async () => {
      return expect(async () =>
        discordService.startThreadFromMessage("fake-channel", "fake-message", "a".repeat(101)),
      ).rejects.toThrow(new Error("Thread name must be 100 characters or fewer"));
    });
  });

  describe("deleteMessage", () => {
    it("deletes a message", async () => {
      await expect(
        discordService.deleteMessage("fake-channel", "fake-message-delete", "Test reason"),
      ).resolves.toBeUndefined();

      expect(mockFetch).toHaveBeenCalledWith(
        "https://discord.com/api/v10/channels/fake-channel/messages/fake-message-delete",
        {
          body: null,
          headers: new Headers({
            Authorization: "Bot DISCORD_TOKEN",
            "content-type": "application/json;charset=UTF-8",
            "X-Audit-Log-Reason": "Test reason",
          }),
          method: "DELETE",
        },
      );
    });

    it("throws an error if the message cannot be deleted", async () => {
      mockFetch.mockResolvedValue(new Response("Bad request", { status: 400, statusText: "Bad request" }));

      await expect(discordService.deleteMessage("fake-channel", "fake-message-delete", "Test reason")).rejects.toThrow(
        new Error(`Failed to fetch data from Discord API (HTTP 400): Bad request`),
      );
    });
  });

  describe("getDiscordUserId()", () => {
    it("returns id from interaction member user", () => {
      const id = discordService.getDiscordUserId(fakeButtonClickInteraction);

      expect(id).toEqual("discord_user_01");
    });

    it("returns id from interaction user if no member property on interaction", () => {
      const cloneInteraction = { ...fakeButtonClickInteraction };
      cloneInteraction.user = Preconditions.checkExists(cloneInteraction.member).user;
      delete cloneInteraction.member;

      const id = discordService.getDiscordUserId(cloneInteraction);

      expect(id).toEqual("discord_user_01");
    });

    it("throws an error if no member user and no user on interaction", () => {
      const cloneInteraction = { ...fakeButtonClickInteraction };
      delete cloneInteraction.member;
      delete cloneInteraction.user;

      expect(() => discordService.getDiscordUserId(cloneInteraction)).toThrow("No user found on interaction");
    });
  });

  describe("getGuildMember()", () => {
    it("caches guild members per guild and user", async () => {
      mockFetch.mockImplementation(async (path) => {
        if (typeof path !== "string") {
          throw new Error("unexpected path type");
        }

        const prefix = "https://discord.com/api/v10";
        if (path === `${prefix}/guilds/guild-a/members/shared-user`) {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                aGuildMemberWith({
                  user: {
                    id: "member-in-guild-a",
                    username: "user-a",
                    global_name: "user-a",
                    discriminator: "1234",
                    avatar: "avatar-a",
                  },
                }),
              ),
            ),
          );
        }

        if (path === `${prefix}/guilds/guild-b/members/shared-user`) {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                aGuildMemberWith({
                  user: {
                    id: "member-in-guild-b",
                    username: "user-b",
                    global_name: "user-b",
                    discriminator: "1234",
                    avatar: "avatar-b",
                  },
                }),
              ),
            ),
          );
        }

        return Promise.reject(new Error(`Invalid path: ${path}`));
      });

      const guildAMember = await discordService.getGuildMember("guild-a", "shared-user");
      const guildBMember = await discordService.getGuildMember("guild-b", "shared-user");

      expect(Preconditions.checkExists(guildAMember.user).id).toBe("member-in-guild-a");
      expect(Preconditions.checkExists(guildBMember.user).id).toBe("member-in-guild-b");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("bypasses in-memory cache when edge cache is disabled", async () => {
      let callCount = 0;
      mockFetch.mockImplementation(async (path) => {
        if (typeof path !== "string") {
          throw new Error("unexpected path type");
        }

        const prefix = "https://discord.com/api/v10";
        if (path !== `${prefix}/guilds/guild-a/members/shared-user`) {
          return Promise.reject(new Error(`Invalid path: ${path}`));
        }

        callCount += 1;
        const userId = callCount === 1 ? "member-from-cacheable-fetch" : "member-from-fresh-fetch";
        return Promise.resolve(
          new Response(
            JSON.stringify(
              aGuildMemberWith({
                user: {
                  id: userId,
                  username: userId,
                  global_name: userId,
                  discriminator: "1234",
                  avatar: "avatar",
                },
              }),
            ),
          ),
        );
      });

      const cachedMember = await discordService.getGuildMember("guild-a", "shared-user");
      const refreshedMember = await discordService.getGuildMember("guild-a", "shared-user", { useEdgeCache: false });

      expect(Preconditions.checkExists(cachedMember.user).id).toBe("member-from-cacheable-fetch");
      expect(Preconditions.checkExists(refreshedMember.user).id).toBe("member-from-fresh-fetch");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe("computeMemberPermissions()", () => {
    it("returns all permissions for the guild owner", async () => {
      vi.spyOn(discordService, "getGuild").mockResolvedValue({
        id: "fake-guild-id",
        owner_id: "fake-owner-id",
        roles: [
          {
            id: "fake-guild-id",
            name: "@everyone",
            permissions: "0",
          },
        ],
      } as APIGuild);

      vi.spyOn(discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith());

      const permissions = await discordService.computeMemberPermissions("fake-guild-id", "fake-owner-id");

      expect(permissions).toBeGreaterThan(0n);
      expect((permissions & PermissionFlagsBits.Administrator) !== 0n).toBe(true);
    });

    it("combines @everyone and member role permissions", async () => {
      const getGuildSpy = vi.spyOn(discordService, "getGuild").mockResolvedValue({
        id: "fake-guild-id",
        roles: [
          {
            id: "fake-guild-id",
            name: "@everyone",
            permissions: "1",
          },
          {
            id: "mod-role",
            name: "mod",
            permissions: "4",
          },
        ],
      } as APIGuild);

      const getGuildMemberSpy = vi
        .spyOn(discordService, "getGuildMember")
        .mockResolvedValue(aGuildMemberWith({ roles: ["mod-role"] }));

      const permissions = await discordService.computeMemberPermissions("fake-guild-id", "fake-user-id");

      expect(getGuildSpy).toHaveBeenCalledWith("fake-guild-id");
      expect(getGuildMemberSpy).toHaveBeenCalledWith("fake-guild-id", "fake-user-id", { useEdgeCache: false });
      expect(permissions).toEqual(5n);
    });

    it("returns all permissions when administrator permission is present", async () => {
      vi.spyOn(discordService, "getGuild").mockResolvedValue({
        id: "fake-guild-id",
        roles: [
          {
            id: "fake-guild-id",
            name: "@everyone",
            permissions: "1",
          },
          {
            id: "admin-role",
            name: "admin",
            permissions: PermissionFlagsBits.Administrator.toString(),
          },
        ],
      } as APIGuild);

      vi.spyOn(discordService, "getGuildMember").mockResolvedValue(aGuildMemberWith({ roles: ["admin-role"] }));

      const permissions = await discordService.computeMemberPermissions("fake-guild-id", "fake-user-id");

      expect(permissions).toBeGreaterThan(0n);
      expect((permissions & PermissionFlagsBits.Administrator) !== 0n).toBe(true);
    });
  });

  describe("interaction metadata", () => {
    it("stores interaction metadata in KV", async () => {
      const putSpy = vi.spyOn(env.APP_DATA, "put");

      await discordService.setInteractionMetadata("token-1", { queueNumber: 777, userId: "user-1" });

      expect(putSpy).toHaveBeenCalledWith("interactionMetadata:token-1", '{"queueNumber":777,"userId":"user-1"}', {
        expirationTtl: 3600,
      });
    });

    it("retrieves interaction metadata from KV", async () => {
      const getSpy = vi.spyOn(env.APP_DATA, "get").mockResolvedValue({ queueNumber: 888 } as never);

      const metadata = await discordService.getInteractionMetadata<{ queueNumber: number }>("token-2");

      expect(getSpy).toHaveBeenCalledWith("interactionMetadata:token-2", "json");
      expect(metadata).toEqual({ queueNumber: 888 });
    });
  });

  describe("getMessages()", () => {
    it("fetches messages for a channel", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify([apiMessage])));

      const messages = await discordService.getMessages("fake-channel");

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel/messages", {
        body: null,
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "GET",
      });
      expect(messages).toEqual([apiMessage]);
    });
  });

  describe("findExistingSeriesStatsThreadLocation()", () => {
    function aSeriesOverviewEmbedWith(queueNumber: number): APIEmbed {
      return {
        type: EmbedType.Rich,
        color: EmbedColors.INFO,
        title: `Series stats for queue #${queueNumber.toString()} (🦅 2:1 🐍)`,
      };
    }

    function aSearchResultWith(messages: APIMessage[]): unknown {
      return { doing_deep_historical_index: false, total_results: messages.length, messages: messages.map((m) => [m]) };
    }

    it("returns the thread and parent overview message id when the overview message started a thread", async () => {
      const overviewMessage: APIMessage = {
        ...apiMessage,
        id: "overview-message-id",
        channel_id: "parent-channel-id",
        embeds: [aSeriesOverviewEmbedWith(777)],
        thread: { id: "new-thread-id", type: ChannelType.PublicThread } as APIChannel,
      };
      mockFetch.mockResolvedValue(new Response(JSON.stringify(aSearchResultWith([overviewMessage]))));

      const result = await discordService.findExistingSeriesStatsThreadLocation("fake-guild-id", 777);

      expect(result).toEqual({
        threadId: "new-thread-id",
        parentOverviewMessage: { channelId: "parent-channel-id", messageId: "overview-message-id" },
      });
    });

    it("returns just the thread id when the overview message already lives inside a thread", async () => {
      const overviewMessage: APIMessage = {
        ...apiMessage,
        id: "overview-message-id",
        channel_id: "existing-thread-id",
        embeds: [aSeriesOverviewEmbedWith(777)],
      };
      mockFetch.mockResolvedValue(new Response(JSON.stringify(aSearchResultWith([overviewMessage]))));
      vi.spyOn(discordService, "getChannel").mockResolvedValue({
        id: "existing-thread-id",
        type: ChannelType.PublicThread,
      } as APIChannel);

      const result = await discordService.findExistingSeriesStatsThreadLocation("fake-guild-id", 777);

      expect(result).toEqual({ threadId: "existing-thread-id" });
    });

    it("returns undefined when no matching overview message is found", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(aSearchResultWith([]))));

      const result = await discordService.findExistingSeriesStatsThreadLocation("fake-guild-id", 777);

      expect(result).toBeUndefined();
    });

    it("returns undefined when the overview message's channel is not a thread and started none", async () => {
      const overviewMessage: APIMessage = {
        ...apiMessage,
        id: "overview-message-id",
        channel_id: "plain-channel-id",
        embeds: [aSeriesOverviewEmbedWith(777)],
      };
      mockFetch.mockResolvedValue(new Response(JSON.stringify(aSearchResultWith([overviewMessage]))));
      vi.spyOn(discordService, "getChannel").mockResolvedValue({
        id: "plain-channel-id",
        type: ChannelType.GuildText,
      } as APIChannel);

      const result = await discordService.findExistingSeriesStatsThreadLocation("fake-guild-id", 777);

      expect(result).toBeUndefined();
    });

    it("throws an actionable error when the search index isn't ready", async () => {
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            message: "The search index is not ready",
            code: 110000,
            documents_indexed: 0,
            retry_after: 5,
          }),
        ),
      );

      await expect(discordService.findExistingSeriesStatsThreadLocation("fake-guild-id", 777)).rejects.toThrow(
        "Discord is still indexing recent messages for search. Please try again in a few seconds.",
      );
    });
  });

  describe("findBotMessagesInThread()", () => {
    it("returns only matching search messages for the given thread", async () => {
      const contextMessage: APIMessage = { ...apiMessage, id: "context-message" };
      const firstMessage: APIMessage = { ...apiMessage, id: "message-1" };
      const secondMessage: APIMessage = { ...apiMessage, id: "message-2" };
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            doing_deep_historical_index: false,
            total_results: 2,
            messages: [[contextMessage, firstMessage], [secondMessage]],
          }),
        ),
      );

      const messages = await discordService.findBotMessagesInThread("fake-guild-id", "fake-thread-id");

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("channel_id=fake-thread-id"),
        expect.objectContaining({ method: "GET" }),
      );
      expect(messages).toEqual([firstMessage, secondMessage]);
    });

    it("throws an actionable error when the search index isn't ready", async () => {
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            message: "The search index is not ready",
            code: 110000,
            documents_indexed: 0,
            retry_after: 5,
          }),
        ),
      );

      await expect(discordService.findBotMessagesInThread("fake-guild-id", "fake-thread-id")).rejects.toThrow(
        "Discord is still indexing recent messages for search. Please try again in a few seconds.",
      );
    });

    it("throws a rate-limit specific error when search is rate limited", async () => {
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            message: "You are being rate limited.",
            retry_after: 2,
          }),
        ),
      );

      await expect(discordService.findBotMessagesInThread("fake-guild-id", "fake-thread-id")).rejects.toThrow(
        "Discord is rate limiting message search. Please try again in a few seconds.",
      );
    });

    it("pages by matching search result groups", async () => {
      const firstPage = Array.from({ length: 25 }, (_, index) => [
        { ...apiMessage, id: `context-${index.toString()}` },
        { ...apiMessage, id: `page-1-message-${index.toString()}` },
      ]);
      const secondPage = [[{ ...apiMessage, id: "page-2-message-0" }]];
      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ doing_deep_historical_index: false, total_results: 26, messages: firstPage })),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ doing_deep_historical_index: false, total_results: 26, messages: secondPage })),
        );

      const messages = await discordService.findBotMessagesInThread("fake-guild-id", "fake-thread-id");

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenNthCalledWith(2, expect.stringContaining("offset=25"), expect.anything());
      expect(messages).toHaveLength(26);
    });

    it("logs a warning and stops after the page limit when every page is full", async () => {
      const logWarnSpy = vi.spyOn(logService, "warn");
      let call = 0;
      mockFetch.mockImplementation(async () => {
        call += 1;
        const page = Array.from({ length: 25 }, (_, index) => [
          { ...apiMessage, id: `message-${call.toString()}-${index.toString()}` },
        ]);
        return Promise.resolve(
          new Response(JSON.stringify({ doing_deep_historical_index: false, total_results: 250, messages: page })),
        );
      });

      const messages = await discordService.findBotMessagesInThread("fake-guild-id", "fake-thread-id");

      expect(messages).toHaveLength(250);
      expect(logWarnSpy).toHaveBeenCalledWith(
        "findBotMessagesInThread: reached page limit while paging through search results",
        expect.anything(),
      );
    });
  });

  describe("findSeriesErrorMessagesInChannel()", () => {
    const query = { queueNumber: 777, resultsChannelId: "results-channel-id", afterMessageId: "neatqueue-message-id" };

    function anErrorMessageWith(id: string, data: Record<string, string>): APIMessage {
      return { ...apiMessage, id, embeds: [new EndUserError("Something broke", { data }).discordEmbed] };
    }

    it("returns only error messages for the queue and results channel posted after the result message", async () => {
      const matchingError = anErrorMessageWith("matching-error", { Channel: "<#results-channel-id>", Queue: "777" });
      const contextError = anErrorMessageWith("context-error", { Channel: "<#results-channel-id>", Queue: "777" });
      const otherQueueError = anErrorMessageWith("other-queue", { Channel: "<#results-channel-id>", Queue: "778" });
      const otherChannelError = anErrorMessageWith("other-channel", { Channel: "<#other-channel-id>", Queue: "777" });
      const nonErrorMessage: APIMessage = { ...apiMessage, id: "non-error", embeds: [] };
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            doing_deep_historical_index: false,
            total_results: 4,
            messages: [[contextError, matchingError], [otherQueueError], [otherChannelError], [nonErrorMessage]],
          }),
        ),
      );

      const messages = await discordService.findSeriesErrorMessagesInChannel("fake-guild-id", "post-channel-id", query);

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining("channel_id=post-channel-id"),
        expect.objectContaining({ method: "GET" }),
      );
      expect(mockFetch).toHaveBeenCalledWith(expect.stringContaining("min_id=neatqueue-message-id"), expect.anything());
      expect(messages.map((message) => message.id)).toEqual(["matching-error"]);
    });

    it("uses search result group count when deciding whether to fetch another page", async () => {
      const searchGroupsWithContext = Array.from({ length: 13 }, (_, index) => [
        { ...apiMessage, id: `context-${index.toString()}`, embeds: [] },
        { ...apiMessage, id: `result-${index.toString()}`, embeds: [] },
      ]);
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            doing_deep_historical_index: false,
            total_results: 13,
            messages: searchGroupsWithContext,
          }),
        ),
      );

      await discordService.findSeriesErrorMessagesInChannel("fake-guild-id", "post-channel-id", query);

      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it("pages through full pages of search results", async () => {
      const firstPage = Array.from({ length: 25 }, (_, index) => [
        { ...apiMessage, id: `page-1-message-${index.toString()}`, embeds: [] },
      ]);
      const secondPage = [[anErrorMessageWith("page-2-error", { Channel: "<#results-channel-id>", Queue: "777" })]];
      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ doing_deep_historical_index: false, total_results: 26, messages: firstPage })),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ doing_deep_historical_index: false, total_results: 26, messages: secondPage })),
        );

      const messages = await discordService.findSeriesErrorMessagesInChannel("fake-guild-id", "post-channel-id", query);

      expect(mockFetch).toHaveBeenNthCalledWith(2, expect.stringContaining("offset=25"), expect.anything());
      expect(messages.map((message) => message.id)).toEqual(["page-2-error"]);
    });
  });

  describe("findQueueNumberForThread()", () => {
    it("extracts the queue number from the most recent overview embed", async () => {
      const overviewMessage: APIMessage = {
        ...apiMessage,
        id: "overview-message-id",
        embeds: [
          {
            type: EmbedType.Rich,
            color: EmbedColors.INFO,
            title: "Series stats for queue #777 (🦅 2:1 🐍)",
          },
        ],
      };
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({ doing_deep_historical_index: false, total_results: 1, messages: [[overviewMessage]] }),
        ),
      );

      const queueNumber = await discordService.findQueueNumberForThread("fake-guild-id", "fake-thread-id");

      expect(queueNumber).toEqual(777);
    });

    it("returns undefined when no overview embed is found among the results", async () => {
      const nonOverviewMessage: APIMessage = { ...apiMessage, id: "non-overview-message-id", embeds: [] };
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({ doing_deep_historical_index: false, total_results: 1, messages: [[nonOverviewMessage]] }),
        ),
      );

      const queueNumber = await discordService.findQueueNumberForThread("fake-guild-id", "fake-thread-id");

      expect(queueNumber).toBeUndefined();
    });

    it("throws an actionable error when the search index isn't ready", async () => {
      mockFetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            message: "The search index is not ready",
            code: 110000,
            documents_indexed: 0,
            retry_after: 5,
          }),
        ),
      );

      await expect(discordService.findQueueNumberForThread("fake-guild-id", "fake-thread-id")).rejects.toThrow(
        "Discord is still indexing recent messages for search. Please try again in a few seconds.",
      );
    });

    it("pages to a later page when the overview embed isn't in the first page", async () => {
      const firstPage = Array.from({ length: 25 }, (_, index) => [
        { ...apiMessage, id: `page-1-message-${index.toString()}`, embeds: [] },
      ]);
      const overviewMessage: APIMessage = {
        ...apiMessage,
        id: "overview-message-id",
        embeds: [{ type: EmbedType.Rich, color: EmbedColors.INFO, title: "Series stats for queue #777 (🦅 2:1 🐍)" }],
      };
      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ doing_deep_historical_index: false, total_results: 26, messages: firstPage })),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ doing_deep_historical_index: false, total_results: 26, messages: [[overviewMessage]] }),
          ),
        );

      const queueNumber = await discordService.findQueueNumberForThread("fake-guild-id", "fake-thread-id");

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenNthCalledWith(2, expect.stringContaining("offset=25"), expect.anything());
      expect(queueNumber).toEqual(777);
    });

    it("logs a warning and returns undefined after the page limit when every page is full", async () => {
      const logWarnSpy = vi.spyOn(logService, "warn");
      mockFetch.mockImplementation(async () => {
        const page = Array.from({ length: 25 }, (_, index) => [
          { ...apiMessage, id: `message-${index.toString()}`, embeds: [] },
        ]);
        return Promise.resolve(
          new Response(JSON.stringify({ doing_deep_historical_index: false, total_results: 250, messages: page })),
        );
      });

      const queueNumber = await discordService.findQueueNumberForThread("fake-guild-id", "fake-thread-id");

      expect(queueNumber).toBeUndefined();
      expect(logWarnSpy).toHaveBeenCalledWith(
        "findQueueNumberForThread: reached page limit without finding an overview embed",
        expect.anything(),
      );
    });
  });

  describe("getEmojiFromName()", () => {
    it.each([
      ["KillingSpree", "<:KillingSpree:1322803050347499541>"],
      ["Killionaire", "<:Killionaire:1322814735539896423>"],
      ["Counter-snipe", "<:Countersnipe:1322885512209633320>"],
      ["Hold This", "<:HoldThis:1322884625739026463>"],
    ])("%s -> %s", (name, expected) => {
      expect(discordService.getEmojiFromName(name)).toEqual(expected);
    });
  });

  describe("getTimestamp()", () => {
    it("returns a discord formatted timestamp", () => {
      const timestamp = discordService.getTimestamp("2024-12-06T11:05:39.576Z");

      expect(timestamp).toEqual("<t:1733483139:f>");
    });
  });

  describe("getReadableAssociationReason()", () => {
    const association = aFakeDiscordAssociationsRow();

    it.each([
      {
        reason: AssociationReason.CONNECTED,
        reasonString: "AssociationReason.CONNECTED",
        expected: "Connected Halo account",
      },
      {
        reason: AssociationReason.MANUAL,
        reasonString: "AssociationReason.MANUAL",
        expected: "Manually claimed Halo account",
      },
      {
        reason: AssociationReason.USERNAME_SEARCH,
        reasonString: "AssociationReason.USERNAME_SEARCH",
        expected: "Matched Discord Username to Halo account",
      },
      {
        reason: AssociationReason.DISPLAY_NAME_SEARCH,
        reasonString: "AssociationReason.DISPLAY_NAME_SEARCH",
        expected: 'Matched Discord Display Name to Halo account "fake-display-name"',
      },
      {
        reason: AssociationReason.GAME_SIMILARITY,
        reasonString: "AssociationReason.GAME_SIMILARITY",
        expected: "Fuzzy matched Discord Username / Display name from a previous series",
      },
      {
        reason: AssociationReason.UNKNOWN,
        reasonString: "AssociationReason.UNKNOWN",
        expected: "Unknown",
      },
    ])("$reasonString -> $expected", ({ reason, expected }) => {
      expect(
        discordService.getReadableAssociationReason({
          ...association,
          AssociationReason: reason,
          DiscordDisplayNameSearched: "fake-display-name",
        }),
      ).toEqual(expected);
    });
  });

  describe("rate limiting", () => {
    const now = new Date("2025-01-01T00:00:00.000000+00:00").getTime();
    const appConfigKv = new Map<string, string>();
    let appConfigGetSpy: MockInstance;
    let appConfigPutSpy: MockInstance;

    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(now);

      appConfigGetSpy = vi.spyOn(env.APP_DATA, "get");
      appConfigGetSpy.mockImplementation(async (key: string) => Promise.resolve(appConfigKv.get(key)));

      appConfigPutSpy = vi.spyOn(env.APP_DATA, "put");
      appConfigPutSpy.mockImplementation(async (key: string, value: string) => {
        appConfigKv.set(key, value);
        return Promise.resolve();
      });
    });

    afterEach(() => {
      appConfigKv.clear();
      vi.useRealTimers();
    });

    it("fetches rate limit from app config", async () => {
      await discordService.createMessage("fake-channel", { content: "fake-content" });

      expect(appConfigGetSpy).toHaveBeenCalledWith("rateLimit./channels/fake-channel/messages", { type: "json" });
    });

    describe("path grouping", () => {
      it("groups /guilds/fake-guild-id/members/* calls under the same rate limit path", async () => {
        await discordService.getUsers("fake-guild-id", ["fake-id-01", "fake-id-02"]);

        expect(appConfigGetSpy).toHaveBeenCalledTimes(2);
        expect(appConfigGetSpy).toHaveBeenNthCalledWith(1, "rateLimit./guilds/fake-guild-id/members/*", {
          type: "json",
        });
        expect(appConfigGetSpy).toHaveBeenNthCalledWith(2, "rateLimit./guilds/fake-guild-id/members/*", {
          type: "json",
        });
      });
    });

    it("puts rate limit in app config when headers are present", async () => {
      const resetSeconds = Math.floor((now + 100 * 1000) / 1000);
      const response = new Response(null, {
        status: 204,
        headers: {
          "x-ratelimit-reset-after": "1",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": resetSeconds.toString(),
        },
      });

      mockFetch.mockResolvedValue(response);

      await discordService.createMessage("fake-channel", { content: "fake-content" });
      vi.runAllTimers();

      expect(appConfigPutSpy).toHaveBeenCalledWith(
        "rateLimit./channels/fake-channel/messages",
        `{"remaining":0,"reset":${resetSeconds.toString()},"resetAfter":1}`,
        {
          expirationTtl: 60,
        },
      );
    });

    it("waits for the rate limit to reset", async () => {
      const delayMs = 100;
      const resetSeconds = Math.floor((now + delayMs) / 1000);
      appConfigKv.set(
        "rateLimit./channels/fake-channel/messages",
        `{"remaining":0,"reset":${resetSeconds.toString()},"resetAfter":1}`,
      );

      const promise = discordService.createMessage("fake-channel", { content: "fake-content" });

      expect(mockFetch).not.toHaveBeenCalled();

      vi.advanceTimersByTime(delayMs - 10);
      expect(mockFetch).not.toHaveBeenCalled();

      vi.advanceTimersByTime(10);
      await promise;
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("handles http status 429 response with rate limit headers and retries once", async () => {
      const resetSeconds = Math.floor((now + 100) / 1000);
      const response = new Response(null, {
        status: 429,
        headers: {
          "x-ratelimit-reset-after": "1",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": resetSeconds.toString(),
        },
      });

      mockFetch
        .mockClear()
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await Promise.all([
        discordService.createMessage("fake-channel", { content: "fake-content" }),
        vi.advanceTimersByTimeAsync(100),
      ]);

      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("throws an error if http 429 is returned twice", async () => {
      const resetSeconds = Math.floor((now + 100) / 1000);
      const response = new Response("Too many requests", {
        status: 429,
        statusText: "Too many requests",
        headers: {
          "x-ratelimit-reset-after": "1",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": resetSeconds.toString(),
        },
      });

      mockFetch.mockClear().mockResolvedValueOnce(response).mockResolvedValueOnce(response);

      await expect(async () =>
        Promise.all([
          discordService.createMessage("fake-channel", { content: "fake-content" }),
          vi.advanceTimersByTimeAsync(100),
        ]),
      ).rejects.toThrow(new Error("Failed to fetch data from Discord API (HTTP 429): Too many requests"));

      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("handles rate limit headers correctly", async () => {
      const resetSeconds = Math.floor((now + 200) / 1000);
      const response = new Response(null, {
        status: 204,
        headers: {
          "x-ratelimit-reset-after": "2",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": resetSeconds.toString(),
        },
      });

      mockFetch.mockResolvedValue(response);

      await discordService.createMessage("fake-channel", { content: "test-content" });
      vi.runAllTimers();

      expect(appConfigPutSpy).toHaveBeenCalledWith(
        "rateLimit./channels/fake-channel/messages",
        `{"remaining":0,"reset":${resetSeconds.toString()},"resetAfter":2}`,
        {
          expirationTtl: 60,
        },
      );
    });

    it("debounces rate limit writes to app config", async () => {
      const resetSeconds = Math.floor((now + 300) / 1000);
      const response = new Response(null, {
        status: 204,
        headers: {
          "x-ratelimit-reset-after": "3",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": resetSeconds.toString(),
        },
      });

      mockFetch.mockResolvedValue(response);

      const promise1 = discordService.createMessage("fake-channel", { content: "test-content" });
      const promise2 = discordService.createMessage("fake-channel", { content: "test-content-2" });

      await Promise.all([promise1, promise2]);

      vi.advanceTimersByTime(1000);

      expect(appConfigPutSpy).toHaveBeenCalledTimes(1);
      expect(appConfigPutSpy).toHaveBeenCalledWith(
        "rateLimit./channels/fake-channel/messages",
        `{"remaining":0,"reset":${resetSeconds.toString()},"resetAfter":3}`,
        {
          expirationTtl: 60,
        },
      );
    });

    it("properly converts Discord rate limit reset time from seconds to milliseconds", async () => {
      const delayMs = 5000;
      const resetSeconds = Math.floor((now + delayMs) / 1000);
      appConfigKv.set(
        "rateLimit./channels/fake-channel/messages",
        `{"remaining":0,"reset":${resetSeconds.toString()},"resetAfter":5}`,
      );

      const promise = discordService.createMessage("fake-channel", { content: "fake-content" });

      expect(mockFetch).not.toHaveBeenCalled();

      vi.advanceTimersByTime(4900);
      expect(mockFetch).not.toHaveBeenCalled();

      vi.advanceTimersByTime(100);
      await promise;
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("respects the 90 second maximum wait time for worker environment", async () => {
      const resetSeconds = Math.floor((now + 120 * 1000) / 1000);
      appConfigKv.set(
        "rateLimit./channels/fake-channel/messages",
        `{"remaining":0,"reset":${resetSeconds.toString()},"resetAfter":120}`,
      );

      const promise = discordService.createMessage("fake-channel", { content: "fake-content" });

      expect(mockFetch).not.toHaveBeenCalled();

      vi.advanceTimersByTime(90 * 1000);
      await promise;
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("handles http status 429 with code 1015 (CloudFlare rate limit) and retries after 10 seconds", async () => {
      const response = new Response(JSON.stringify({ code: 1015, message: "CloudFlare rate limit" }), {
        status: 429,
        statusText: "Too Many Requests",
      });

      mockFetch
        .mockClear()
        .mockResolvedValueOnce(response)
        .mockResolvedValueOnce(new Response(null, { status: 204 }));

      await Promise.all([
        discordService.createMessage("fake-channel", { content: "fake-content" }),
        vi.advanceTimersByTimeAsync(10000),
      ]);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(appConfigPutSpy).toHaveBeenCalledWith(
        "rateLimit./channels/fake-channel/messages",
        expect.stringContaining('"resetAfter":10') as string,
        {
          expirationTtl: 60,
        },
      );
    });

    it("throws error if http 429 with code 1015 is returned twice", async () => {
      const response = new Response(JSON.stringify({ code: 1015, message: "CloudFlare rate limit" }), {
        status: 429,
        statusText: "Too Many Requests",
      });

      mockFetch.mockClear().mockResolvedValueOnce(response).mockResolvedValueOnce(response);

      await expect(async () =>
        Promise.all([
          discordService.createMessage("fake-channel", { content: "fake-content" }),
          vi.advanceTimersByTimeAsync(10000),
        ]),
      ).rejects.toThrow();

      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("only retries on code 1015, not other 429 errors without retry flag", async () => {
      const response = new Response(JSON.stringify({ code: 0, message: "Too many requests" }), {
        status: 429,
        statusText: "Too Many Requests",
      });

      mockFetch.mockClear().mockResolvedValue(response);

      await expect(discordService.createMessage("fake-channel", { content: "fake-content" })).rejects.toThrow();

      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("editMessage()", () => {
    it("edits a message", async () => {
      const data = { content: "edited content" };
      const mockResponse = { id: "message-id", content: "edited content" };
      mockFetch.mockResolvedValue(new Response(JSON.stringify(mockResponse)));

      const result = await discordService.editMessage("channel-id", "message-id", data);

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/channel-id/messages/message-id", {
        method: "PATCH",
        body: JSON.stringify(data),
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
      });
      expect(result).toEqual(mockResponse);
    });
  });

  describe("getDateFromTimestamp()", () => {
    it("converts a Discord timestamp to a Date", () => {
      const timestamp = "<t:1733483139:f>";
      const result = discordService.getDateFromTimestamp(timestamp);

      expect(result).toEqual(new Date(1733483139 * 1000));
    });

    it("handles different timestamp formats", () => {
      const formats = ["f", "F", "d", "D", "t", "T", "R"];

      formats.forEach((format) => {
        const timestamp = `<t:1733483139:${format}>`;
        const result = discordService.getDateFromTimestamp(timestamp);
        expect(result).toEqual(new Date(1733483139 * 1000));
      });
    });

    it("throws an error for invalid timestamp format", () => {
      expect(() => discordService.getDateFromTimestamp("invalid")).toThrow("Invalid timestamp format: invalid");
    });

    it("throws an error for malformed Discord timestamp", () => {
      expect(() => discordService.getDateFromTimestamp("<t:abc:f>")).toThrow("Invalid timestamp format: <t:abc:f>");
    });
  });

  describe("getRankEmoji", () => {
    beforeEach(() => {
      vi.spyOn(discordService, "getEmojiFromName").mockImplementation((name: string) => `<:${name}:id>`);
    });

    it("returns Onyx emoji for Onyx tier", () => {
      expect(
        discordService.getRankEmoji({
          rankTier: "Onyx",
          subTier: 1,
          initialMeasurementMatches: 5,
          measurementMatchesRemaining: 0,
        }),
      ).toBe("<:Onyx:id>");
    });

    it("returns Unranked emoji for empty tier", () => {
      expect(
        discordService.getRankEmoji({
          rankTier: "",
          subTier: 2,
          initialMeasurementMatches: 5,
          measurementMatchesRemaining: 3,
        }),
      ).toBe("<:Unranked_2of5:id>");
    });

    it("returns correct emoji for other tiers", () => {
      expect(
        discordService.getRankEmoji({
          rankTier: "Diamond",
          subTier: 5,
          initialMeasurementMatches: 5,
          measurementMatchesRemaining: 0,
        }),
      ).toBe("<:Diamond6:id>");
      expect(
        discordService.getRankEmoji({
          rankTier: "Gold",
          subTier: 1,
          initialMeasurementMatches: 5,
          measurementMatchesRemaining: 0,
        }),
      ).toBe("<:Gold2:id>");
    });
  });

  describe("updateChannel()", () => {
    const fakeChannel: APIChannel = {
      id: "fake-channel-id",
      type: ChannelType.GuildText,
      name: "updated-channel-name",
      position: 0,
      permission_overwrites: [],
      last_message_id: null,
      guild_id: "guild-id",
      parent_id: null,
      rate_limit_per_user: 0,
      topic: null,
      nsfw: false,
    };

    it("updates a channel with name only", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(fakeChannel)));

      const data = { name: "new-channel-name" };
      const response = await discordService.updateChannel("fake-channel-id", data);

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel-id", {
        body: JSON.stringify({ name: "new-channel-name" }),
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "PATCH",
      });

      expect(response).toEqual(fakeChannel);
    });

    it("updates a channel with name and audit log reason", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(fakeChannel)));

      const data = { name: "new-channel-name", reason: "Live match tracking" };
      const response = await discordService.updateChannel("fake-channel-id", data);

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel-id", {
        body: JSON.stringify({ name: "new-channel-name" }),
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
          "X-Audit-Log-Reason": "Live match tracking",
        }),
        method: "PATCH",
      });

      expect(response).toEqual(fakeChannel);
    });

    it("updates a channel without audit log reason when reason is empty string", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(fakeChannel)));

      const data = { name: "new-channel-name", reason: "" };
      const response = await discordService.updateChannel("fake-channel-id", data);

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel-id", {
        body: JSON.stringify({ name: "new-channel-name" }),
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "PATCH",
      });

      expect(response).toEqual(fakeChannel);
    });

    it("updates a channel without audit log reason when reason is undefined", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify(fakeChannel)));

      const data = { name: "new-channel-name" };
      const response = await discordService.updateChannel("fake-channel-id", data);

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/fake-channel-id", {
        body: JSON.stringify({ name: "new-channel-name" }),
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "PATCH",
      });

      expect(response).toEqual(fakeChannel);
    });

    it("throws an error if discord api returns an error", async () => {
      mockFetch.mockResolvedValue(new Response("Bad request", { status: 400, statusText: "Bad request" }));

      await expect(discordService.updateChannel("fake-channel-id", { name: "new-name" })).rejects.toThrow(
        new Error(`Failed to fetch data from Discord API (HTTP 400): Bad request`),
      );
    });

    it("returns empty data when the response status is 204", async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 204 }));

      const response = await discordService.updateChannel("fake-channel-id", { name: "new-name" });

      expect(response).toEqual({});
    });
  });

  describe("trySetThreadName()", () => {
    it("renames the thread", async () => {
      mockFetch.mockResolvedValue(new Response(JSON.stringify({ id: "thread-id" })));

      await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)", "Queue #1 series stats");

      expect(mockFetch).toHaveBeenCalledWith("https://discord.com/api/v10/channels/thread-id", {
        body: JSON.stringify({ name: "Queue #1 series stats (2:1)" }),
        headers: new Headers({
          Authorization: "Bot DISCORD_TOKEN",
          "content-type": "application/json;charset=UTF-8",
        }),
        method: "PATCH",
      });
    });

    it("skips the rename when the thread already has the name", async () => {
      await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)", "Queue #1 series stats (2:1)");

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("skips the rename and logs info when the name exceeds 100 characters", async () => {
      const infoSpy = vi.spyOn(logService, "info");

      await discordService.trySetThreadName("thread-id", "a".repeat(101));

      expect(mockFetch).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith("Skipping thread rename, name exceeds 100 characters", expect.any(Map));
    });

    it("logs info without a warning and does not throw when discord returns an error", async () => {
      const infoSpy = vi.spyOn(logService, "info");
      const warnSpy = vi.spyOn(logService, "warn");
      mockFetch.mockResolvedValue(
        new Response(JSON.stringify({ code: 50013, message: "Missing Permissions" }), { status: 403 }),
      );

      await expect(
        discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)"),
      ).resolves.toBeUndefined();

      expect(infoSpy).toHaveBeenCalledWith("Failed to rename thread", expect.any(Map));
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it("skips the rename without waiting when the rate limit is already exhausted", async () => {
      const infoSpy = vi.spyOn(logService, "info");
      const appConfigGetSpy: MockInstance = vi.spyOn(env.APP_DATA, "get");
      appConfigGetSpy.mockImplementation(async () =>
        Promise.resolve({ limit: 2, remaining: 0, reset: Date.now() / 1000 + 600, resetAfter: 600 }),
      );

      await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)");

      expect(mockFetch).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith("Failed to rename thread", expect.any(Map));
    });

    it("does not retry when rate limited", async () => {
      mockFetch.mockResolvedValue(
        new Response(JSON.stringify({ code: 0, message: "You are being rate limited.", retry_after: 300 }), {
          status: 429,
          headers: { "X-RateLimit-Reset": "9999999999", "X-RateLimit-Reset-After": "300" },
        }),
      );

      await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)");

      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it("skips a subsequent rename while the rate limit from a 429 is active", async () => {
      mockFetch.mockResolvedValue(
        new Response(JSON.stringify({ code: 0, message: "You are being rate limited.", retry_after: 300 }), {
          status: 429,
          headers: { "Retry-After": "300" },
        }),
      );

      await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)");
      await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)");

      expect(mockFetch).toHaveBeenCalledOnce();
    });

    it("honours a Retry-After longer than the bucket reset", async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockResolvedValue(
          new Response(JSON.stringify({ code: 0, message: "You are being rate limited.", retry_after: 600 }), {
            status: 429,
            headers: {
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(Date.now() / 1000 + 5),
              "X-RateLimit-Reset-After": "5",
              "Retry-After": "600",
            },
          }),
        );

        await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)");
        vi.setSystemTime(Date.now() + 60_000);
        await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)");

        expect(mockFetch).toHaveBeenCalledOnce();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not make channel reads wait on an exhausted rename rate limit", async () => {
      const warnSpy = vi.spyOn(logService, "warn");
      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: "thread-id" }), {
            headers: {
              "X-RateLimit-Limit": "2",
              "X-RateLimit-Remaining": "0",
              "X-RateLimit-Reset": String(Date.now() / 1000 + 600),
              "X-RateLimit-Reset-After": "600",
            },
          }),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: "thread-id" })));

      await discordService.trySetThreadName("thread-id", "Queue #1 series stats (2:1)");
      await discordService.getChannel("thread-id");

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(warnSpy).not.toHaveBeenCalledWith("Discord rate limit pre-emptive wait", expect.any(Map));
    });
  });
});

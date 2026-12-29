"use strict";

const schema = require("./schema");
const policy = require("./policy");
const provider = require("./provider");
const client = require("./client");

module.exports = {
  ...schema,
  ...policy,
  ...provider,
  ...client,
};

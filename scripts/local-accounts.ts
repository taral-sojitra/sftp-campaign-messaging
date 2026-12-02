/**
 * The two accounts seeded into the local MongoDB `user` collection. They use today's
 * custom_fields plus the new v2 block, as the real documents will after migration.
 */
export const LOCAL_ORG = 'local-org';

export const LOCAL_SMS_ACCOUNT = {
  _id: 'local-sms-1',
  org_id: LOCAL_ORG,
  custom_fields: {
    channel: 'sms',
    sftp_ip: 'localhost',
    sftp_port: 2222,
    sftp_username: 'client',
    sftp_folder: '/sftpprod.campaigns/sms/local-sms-1',
    sftp_message_file_pattern: 'MMSG',
    sftp_contacts_file_pattern: 'MDN',
    schedule_frequency: '1-min',
    add_error_code_in_dlr: true,
    add_error_description_in_dlr: true,
    add_sftp_msg_id: true,
    is_delivery_status_lower: false,
    type_x_api_key: 'X-API-KEY',
    email: 'ops@local.test',
    v2: {
      pickup_owner: 'v2',
      tps: 20,
      kaleyra: {
        sid: 'LOCALSID',
        api_key_secret_arn: 'scm/local/kaleyra-api-key',
        callback_profile_id: 'IN_local',
      },
      sftp_key_secret_arn: 'scm/local/sftp-key',
      callback_token_secret_arn: 'scm/local/callback-token',
      report_client_folder: '/sftpprod.campaigns/reports/local-sms-1',
    },
  },
};

export const LOCAL_WHATSAPP_ACCOUNT = {
  _id: 'local-wa-1',
  org_id: LOCAL_ORG,
  custom_fields: {
    channel: 'whatsapp',
    sftp_ip: 'localhost',
    sftp_port: 2222,
    sftp_username: 'client',
    sftp_folder: '/sftpprod.campaigns/whatsapp/local-wa-1',
    sftp_message_file_pattern: 'MMSG',
    sftp_contacts_file_pattern: 'MDN',
    schedule_frequency: '1-min',
    add_error_code_in_dlr: true,
    add_error_description_in_dlr: true,
    add_sftp_msg_id: true,
    is_delivery_status_lower: true,
    type_x_api_key: 'X-API-KEY',
    email: 'ops@local.test',
    v2: {
      pickup_owner: 'v2',
      tps: 20,
      kaleyra: {
        sid: 'LOCALSID',
        api_key_secret_arn: 'scm/local/kaleyra-api-key',
        whatsapp_number: '919999900099',
      },
      sftp_key_secret_arn: 'scm/local/sftp-key',
      callback_token_secret_arn: 'scm/local/callback-token',
      report_client_folder: '/sftpprod.campaigns/reports/local-wa-1',
    },
  },
};

export const LOCAL_ACCOUNTS = [LOCAL_SMS_ACCOUNT, LOCAL_WHATSAPP_ACCOUNT];
